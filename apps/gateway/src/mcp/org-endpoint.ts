import { Client } from '@modelcontextprotocol/client'
import { createMcpHandler, McpServer, type McpServerFactory, type ServerContext, type ToolAnnotations } from '@modelcontextprotocol/server'
import type { Context } from 'hono'
import {
  calledToolName,
  deduplicateUpstreamTools,
  isReadOnlyTool,
  mergeEffectiveAnnotations,
  type AdvertisedTool,
} from '@checkrail-ai/mcp-governance'
import { API_KEY_CLIENT_ID } from '@checkrail-ai/mcp-governance/api-key'
import { z } from 'zod'
import { toolCatalog } from '../catalog.js'
import { emitInvocationEvents, type InvocationEventInput } from '../events/emit.js'
import type { OrgPrincipal } from '../middleware/org.js'
import { env } from '../env.js'
import { listsPartially, withApprovals } from '../upstream/approvals.js'
import { brokeredToken } from '../upstream/broker.js'
import { resolveOrgServers, type OrgServer, type UpstreamConfig } from '../upstream/resolve.js'
import { normalizeMcpResponse } from './ingress.js'
import { loadPinnedToolAnnotations, loadToolPolicy } from '@checkrail-ai/mcp-governance/policy-store'
import { orm } from '@checkrail-ai/database'
import { catalogPinStore, policyStore } from '@checkrail-ai/database/governance'
import {
  callAndRecord,
  catalogTools,
  connectUpstream,
  DEFAULT_MAX_TOOLS_PER_UPSTREAM,
  inputSchemaFor,
  lookupPinnedAnnotations,
  ensureToolHandlers,
  maxToolsPerUpstream,
  policyDenies,
  refuseByPolicy,
  registerBlockedTool,
  registerToolSafe,
  type ToolPolicyContext,
} from './proxy-factory.js'
import { apiFileReader, createOrgSkills, isSkillRequest, LIST_SKILLS, loadAssignedSkills, READ_SKILL, type OrgSkillsContext } from './skills.js'
import { ingressMetadataFromRequest, type McpIngressMetadata } from './telemetry.js'
import { UnaryHttpTransport } from './unary-transport.js'

/**
 * Cap on the tools/list size. Gemini Enterprise enables 100 actions and Copilot
 * Studio 128 tools, and long lists hurt agent accuracy. Tool policy (ADR-0021)
 * filters the list per Team and Agent Client first, so denied tools never take
 * a slot. Past the cap the endpoint switches to overflow mode (ADR-0024):
 * `list_servers`, META_TOOLS, one `{server}__list` per server, the two skill tools
 * (ADR-0032) and connect_account stubs. The other tools are not listed; list and find reach them.
 * ponytail: ChatGPT and Gemini Enterprise snapshot this list until their admin
 * refreshes the connector, so ADR-0019's "no vendor console again" holds only
 * for claude.ai. Nothing here can push a change to them; the admin panel says so.
 */
export const ORG_TOOL_CAP = 100
/** Server ids match ^[a-z0-9][a-z0-9-]*$, so the first `__` always ends the server id. */
export const TOOL_SEPARATOR = '__'
/**
 * ponytail: GitHub's MCP server takes 6–11s to send its 127 KB tools/list, and
 * every request lists again. Upgrade path: serve tools/list from the captured catalog.
 */
const UPSTREAM_TIMEOUT_MS = 20_000
const NOT_LINKED_TOOL = 'connect_account'
/**
 * ADR-0023: CheckRail's own tools, served by the API at /v1/mcp and listed here
 * for every Member with a product role. A reserved server id: no Bundle server
 * or Connector may take it, except the seeded CheckRail Admins bundle, which
 * this endpoint skips.
 */
export const CHECKRAIL_SERVER_ID = 'checkrail'

/** The built-in server: the API, reached with the Member's own Org endpoint token. */
export function checkrailServer(authorization: string): OrgServer {
  return {
    upstream: { id: CHECKRAIL_SERVER_ID, transport: 'http', url: `${env.apiUrl}/v1/mcp`, headers: { authorization }, args: [], env: {} },
    availability: { kind: 'remote' },
  }
}

/** Owners and org admins are product admins; editor and security are assigned (the API's resolveProductRoles). */
export async function hasProductRole(memberId: string): Promise<boolean> {
  const member = await orm.Member.where({ id: memberId }).select('role').first()
  if (!member) return false
  if (member.role === 'owner' || member.role === 'admin') return true
  return (await orm.ProductRoleAssignment.where({ memberId }).select('id').first()) !== null
}

export interface ListedTool {
  name: string
  description?: string
  inputSchema?: unknown
  annotations?: ToolAnnotations
}

export interface AggregatedTool extends ListedTool {
  serverId: string
  upstreamName: string
}

/**
 * Overflow mode (ADR-0024). Read and write get separate dispatchers so vendor
 * approval UIs still tell them apart: `call_read_tool` carries the read-only hint
 * and reaches only tools their server marks read-only; `call_tool` is marked
 * destructive and reaches every allowed tool.
 */
export const LIST_SERVERS = 'list_servers'
export const FIND_TOOLS = 'find_tools'
export const CALL_READ_TOOL = 'call_read_tool'
export const CALL_TOOL = 'call_tool'
export const META_TOOLS = [FIND_TOOLS, CALL_READ_TOOL, CALL_TOOL]
/** Per-server catalogue, listed in overflow only: `{serverId}__list`. */
export const SERVER_LIST_TOOL = 'list'
const FIND_LIMIT = 10

/** Call an allowed tool; `request` carries the user's answer when the app calls again after an approval prompt. */
type CallTool = (tool: AggregatedTool, args: Record<string, unknown>, request: ServerContext) => ReturnType<typeof callAndRecord>

const isReadOnly = (tool: ListedTool) => isReadOnlyTool(tool)

/**
 * ponytail: lexical ranking, a name hit scoring over a description hit (ADR-0013
 * keeps inference out of the proxy path). O(tools × terms) per call; upgrade
 * path is a BM25 index over the captured catalog.
 */
export function findTools(tools: AggregatedTool[], query: string): AggregatedTool[] {
  const q = query.toLowerCase()
  const terms = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return tools
    .map((tool) => {
      const name = tool.name.toLowerCase()
      const description = (tool.description ?? '').toLowerCase()
      // Exact name is the schema lookup after list_servers / {server}__list.
      const score = (name === q ? 100 : 0) + terms.reduce((sum, term) => sum + (name.includes(term) ? 2 : description.includes(term) ? 1 : 0), 0)
      return { tool, score }
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, FIND_LIMIT)
    .map((hit) => hit.tool)
}

/** The tool a call_tool / call_read_tool request dispatches to, if that is what it is. */
function dispatchedToolName(body: unknown): string | undefined {
  const params = (body as { params?: { name?: unknown; arguments?: { name?: unknown } } } | undefined)?.params
  return (params?.name === CALL_TOOL || params?.name === CALL_READ_TOOL) && typeof params.arguments?.name === 'string'
    ? params.arguments.name
    : undefined
}

export function splitToolName(name: string): { serverId: string; toolName: string } | null {
  const at = name.indexOf(TOOL_SEPARATOR)
  if (at < 1) return null
  return { serverId: name.slice(0, at), toolName: name.slice(at + TOOL_SEPARATOR.length) }
}

export function serverListName(serverId: string): string {
  return `${serverId}${TOOL_SEPARATOR}${SERVER_LIST_TOOL}`
}

export function isServerList(name: string): boolean {
  return splitToolName(name)?.toolName === SERVER_LIST_TOOL
}

export { DEFAULT_MAX_TOOLS_PER_UPSTREAM, maxToolsPerUpstream }
/**
 * Shared `$ref` inlining budget (nodes walked) across all tool schemas in one request.
 * Schemas without a `$ref` are not walked and cost nothing; 1M visits measured ≈ 175 ms.
 * ponytail: spent in listing order, so a large early upstream can leave later upstreams'
 * schemas un-inlined (they are served as advertised). Upgrade path: a per-upstream share.
 */
export const MAX_REQUEST_VISITS = 200_000

/** Union of the listed servers' tools, named `{serverId}__{toolName}` when prefixed (the aggregated endpoint). */
export function aggregateTools(
  listings: { serverId: string; tools: ListedTool[] }[],
  options: { prefixed: boolean; maxToolsPerUpstream?: number; visitBudget?: { visits: number; limit?: number } },
): AggregatedTool[] {
  const cap = options.maxToolsPerUpstream ?? maxToolsPerUpstream()
  const requestBudget = options.visitBudget ?? { visits: 0, limit: MAX_REQUEST_VISITS }
  return listings.flatMap((listing) =>
    deduplicateUpstreamTools(listing.tools).unique.slice(0, cap).map((tool) => ({
      name: options.prefixed ? `${listing.serverId}${TOOL_SEPARATOR}${tool.name}` : tool.name,
      serverId: listing.serverId,
      upstreamName: tool.name,
      description: tool.description,
      inputSchema: inlineLocalRefs(tool.inputSchema, requestBudget),
      annotations: tool.annotations,
    })),
  )
}

/** Every allowed tool under the cap. Past it, none: `{server}__list` and `find_tools` reach them. */
export function directTools(all: AggregatedTool[], overflow: boolean): AggregatedTool[] {
  return overflow ? [] : all
}

const MAX_VISITS = 2_000

/**
 * Inline local `$ref`s (any `#/…` JSON pointer: `$defs`, `definitions`, or a sibling
 * property as zod-to-json-schema emits for reused fields): Copilot Studio silently
 * drops tools whose input schema uses `$ref`. A schema with a cyclic, unresolvable,
 * or over-budget ref graph is returned unchanged. Pass a shared `budget` to also cap
 * total visits across all schemas in a single request.
 */
export function inlineLocalRefs(schema: unknown, budget?: { visits: number; limit?: number }): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  // Most schemas have no `$ref`: skip the walk so they do not spend the shared request budget.
  if (!JSON.stringify(schema).includes('"$ref"')) return schema
  const root = schema as Record<string, unknown>
  const requestLimit = budget?.limit ?? MAX_REQUEST_VISITS
  let unresolved = false
  let visits = 0
  const lookup = (ref: string): unknown => {
    if (!ref.startsWith('#/')) return undefined
    let node: unknown = root
    for (const part of ref.slice(2).split('/')) {
      const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
      // Own keys only: an upstream's `#/__proto__/…` or `#/constructor` must not reach Object.prototype.
      if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined
      node = (node as Record<string, unknown>)[key]
    }
    return node
  }
  const walk = (node: unknown, seen: readonly string[]): unknown => {
    if (unresolved || ++visits > MAX_VISITS || (budget && ++budget.visits > requestLimit)) {
      unresolved = true
      return node
    }
    if (Array.isArray(node)) {
      const out: unknown[] = []
      for (const item of node) {
        out.push(walk(item, seen))
        if (unresolved) return node
      }
      return out
    }
    if (!node || typeof node !== 'object') return node
    const object = node as Record<string, unknown>
    if (typeof object.$ref === 'string') {
      const { $ref, ...siblings } = object
      const target = lookup($ref)
      if (target === undefined || seen.includes($ref) || seen.length > 32) {
        unresolved = true
        return object
      }
      const inlined = walk(target, [...seen, $ref])
      if (unresolved) return object
      return Object.keys(siblings).length > 0 && inlined && typeof inlined === 'object'
        ? { ...(inlined as object), ...(walk(siblings, seen) as object) }
        : inlined
    }
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(object)) {
      if (object === root && (key === '$defs' || key === 'definitions')) continue
      out[key] = walk(value, seen)
      if (unresolved) return object
    }
    return out
  }
  const result = walk(root, [])
  return unresolved ? schema : result
}

/**
 * Server instructions a host shows even when it drops the tool list. Name every
 * reachable server: a client that truncates tools/list still has a token to match.
 */
export function orgInstructions(input: {
  prefixed: boolean
  /** Connected servers that still have an allowed tool, then not-linked ones, in assignment order. */
  servers: string[]
  unavailable: { id: string; reason: string }[]
  unreachable: string[]
  /** Allowed tools not listed directly (overflow mode). */
  unlisted: number
  /** Assigned skills that can be read (ADR-0032). */
  skills?: number
}): string {
  const lines = [
    input.prefixed
      ? 'CheckRail Org endpoint: the MCP servers your organization assigned to you. Tools are named {server}__{tool}.'
      : 'CheckRail Org endpoint: one MCP server your organization assigned to you.',
  ]
  if (input.servers.length > 0) lines.push(`Servers: ${input.servers.join(', ')}.`)
  for (const { id, reason } of input.unavailable) lines.push(`Not available here: ${id} (${reason}).`)
  if (input.unreachable.length > 0) {
    lines.push(`Did not respond in time, try again later: ${input.unreachable.join(', ')}.`)
  }
  if (input.skills) {
    lines.push(`Skills assigned to you by your organization: ${input.skills}. Before a task that a skill covers, read it: call ${LIST_SKILLS}, then ${READ_SKILL}, unless your client loads MCP skills itself.`)
  }
  if (input.unlisted > 0) {
    lines.push(
      `${input.unlisted} more tools are not listed directly. Call ${LIST_SERVERS} for every server and its tool names, or {server}__${SERVER_LIST_TOOL} for one server. Neither includes input schemas. Call ${FIND_TOOLS} with a tool's exact name to get its schema, then ${CALL_READ_TOOL} or ${CALL_TOOL}.`,
    )
  }
  return lines.join('\n')
}

export interface OrgEndpointContext {
  /** Servers to serve this request (already narrowed for a tools/call). */
  servers: OrgServer[]
  unavailable: { id: string; reason: string }[]
  prefixed: boolean
  ingress: McpIngressMetadata
  recordToolCall: (event: InvocationEventInput) => void
  /** Hand each upstream's tools/list to catalog capture (ADR-0015); fire and forget. */
  recordCatalog?: (serverId: string, tools: AdvertisedTool[]) => void
  connect?: (upstream: UpstreamConfig) => Promise<Client>
  /** Optional hook so the request lifecycle can close connected upstream clients in `finally`. */
  onUpstreamClient?: (client: Client) => void
  policy?: ToolPolicyContext
  /** Skills over MCP (ADR-0032). Unset: the setting is off, or this route does not serve skills. */
  skills?: Pick<OrgSkillsContext, 'skills' | 'fetchFile'>
}

function withTimeout<T>(promise: Promise<T>, ms: number, message = 'upstream timeout'): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(message)), ms).unref()),
  ])
}

/**
 * `connect()` bounded by `ms`. A client that connects after the timeout is closed
 * when it arrives: nothing else holds it, and its keep-alive socket would leak.
 */
export function connectWithin<T extends { close(): Promise<void> }>(pending: Promise<T>, ms: number, message?: string): Promise<T> {
  return withTimeout(pending, ms, message).catch((error: unknown) => {
    pending.then((late) => late.close().catch(() => {}), () => {})
    throw error
  })
}

export function createOrgEndpointFactory(ctx: OrgEndpointContext): McpServerFactory {
  const connect =
    ctx.connect ??
    (async (upstream) => {
      if (upstream.id !== CHECKRAIL_SERVER_ID) return (await connectUpstream(upstream, '', false)).client
      // Our own API at a configured address, often private: not an upstream the SSRF guard should judge.
      const client = new Client({ name: 'checkrail-gateway', version: '0.1.0' })
      const transport = new UnaryHttpTransport(upstream.url!, upstream.headers)
      try {
        await client.connect(transport)
      } catch (error) {
        await transport.close().catch(() => {})
        throw error
      }
      return client
    })
  return async () => {
    const remote = ctx.servers.filter((s) => s.availability.kind === 'remote')
    const notLinked = ctx.servers.filter((s) => s.availability.kind === 'not_linked')
    // ponytail: connects every assigned upstream per request (tools/call narrows to
    // one). Upgrade path: serve tools/list from the captured catalog (ADR-0015).
    const connected = await Promise.all(
      remote.map(async (server) => {
        try {
          const upstream = ctx.ingress.canApprove ? withApprovals(server.upstream) : server.upstream
          const client = await connectWithin(connect(upstream), UPSTREAM_TIMEOUT_MS)
          ctx.onUpstreamClient?.(client)
          const { tools: rawTools } = await withTimeout(client.listTools(), UPSTREAM_TIMEOUT_MS)
          // Captured before the serving cap, so tools past it are not seen as removed (bounded by MAX_CATALOG_TOOLS).
          if (server.upstream.id !== CHECKRAIL_SERVER_ID && !listsPartially(upstream)) ctx.recordCatalog?.(server.upstream.id, catalogTools(server.upstream.id, rawTools))
          const { unique: tools, duplicateNames, duplicates } = deduplicateUpstreamTools(rawTools)
          return { serverId: server.upstream.id, client, tools, duplicateNames, duplicates }
        } catch (error) {
          console.warn(`[gateway] org endpoint upstream ${server.upstream.id} failed:`, error instanceof Error ? error.message : error)
          return { serverId: server.upstream.id, client: null, tools: [], duplicateNames: [] as string[], duplicates: [] as ListedTool[] }
        }
      }),
    )
    // Deduplicate fail-closed and enforce policy before the cap: denied tools never take a slot (ADR-0021).
    const blocked: { serverId: string; toolName: string }[] = []
    const blockedKeys = new Set<string>()
    const addBlocked = (serverId: string, toolName: string) => {
      const key = `${serverId}\u0000${toolName}`
      if (blockedKeys.has(key)) return
      blockedKeys.add(key)
      blocked.push({ serverId, toolName })
    }
    const serversWithListTool = new Set<string>()
    const urls = new Map(remote.map((s) => [s.upstream.id, s.upstream.url]))
    const allowed = connected
      .filter((c) => c.client)
      .map((c) => {
        if (c.duplicateNames.length > 0) {
          console.warn(`[gateway] org endpoint upstream ${c.serverId} advertised duplicate tool name(s): ${c.duplicateNames.join(', ')}; dropping fail-closed`)
        }
        for (const dup of c.duplicates) {
          if (dup.name === SERVER_LIST_TOOL) serversWithListTool.add(c.serverId)
          if (policyDenies(ctx.policy, c.serverId, dup, urls.get(c.serverId))) addBlocked(c.serverId, dup.name)
        }
        const kept: ListedTool[] = []
        for (const tool of c.tools) {
          if (tool.name === SERVER_LIST_TOOL) serversWithListTool.add(c.serverId)
          if (policyDenies(ctx.policy, c.serverId, tool, urls.get(c.serverId))) {
            addBlocked(c.serverId, tool.name)
            continue
          }
          const pinned = lookupPinnedAnnotations(ctx.policy?.pinnedAnnotations, c.serverId, tool.name)
          const annotations = mergeEffectiveAnnotations(tool.annotations, pinned)
          kept.push({ ...tool, annotations })
        }
        return { ...c, tools: kept }
      })
    const cap = maxToolsPerUpstream()
    for (const c of allowed) {
      if (c.tools.length > cap) console.warn(`[gateway] org endpoint upstream ${c.serverId} truncated from ${c.tools.length} to ${cap} allowed tools`)
    }
    const all = aggregateTools(allowed, { prefixed: ctx.prefixed, maxToolsPerUpstream: cap })
    const denied = blocked.map((b) => ({ ...b, name: ctx.prefixed ? `${b.serverId}${TOOL_SEPARATOR}${b.toolName}` : b.toolName }))
    // A meta-tool or {server}__list call reaches one server (serversForRequest), which may fit the cap on its own.
    const called = ctx.policy?.calledTool ?? ''
    const isDeniedCall = denied.some((d) => d.name === called)
    const orgSkills =
      ctx.skills &&
      createOrgSkills({
        ...ctx.skills,
        record: (event) =>
          ctx.recordToolCall({
            ...event,
            clientTarget: ctx.ingress.clientTarget,
            protocolEra: ctx.ingress.protocolEra,
            protocolVersion: ctx.ingress.protocolVersion,
            route: ctx.ingress.route,
            fallbackReason: ctx.ingress.fallbackReason,
          }),
      })
    const overflow =
      all.length + notLinked.length + (orgSkills?.toolCount ?? 0) > ORG_TOOL_CAP ||
      (!isDeniedCall &&
        (called === LIST_SERVERS || META_TOOLS.includes(called) || (ctx.prefixed && isServerList(called))) &&
        !all.some((t) => t.name === called))
    const tools = directTools(all, overflow)
    const server = new McpServer(
      { name: 'checkrail-org', version: '0.1.0' },
      {
        instructions: orgInstructions({
          prefixed: ctx.prefixed,
          servers: [
            ...allowed.filter((c) => c.tools.length > 0).map((c) => c.serverId),
            ...notLinked.map((s) => s.upstream.id),
          ],
          unavailable: ctx.unavailable,
          unreachable: connected.filter((c) => !c.client).map((c) => c.serverId),
          unlisted: all.length - tools.length,
          skills: ctx.skills?.skills.length,
        }),
        ...(orgSkills ? { extensions: [orgSkills.extension] } : {}),
      },
    )
    ensureToolHandlers(server)
    const registered = new Set<string>()
    const clients = new Map(connected.map((c) => [c.serverId, c.client]))
    const checkrailClient = clients.get(CHECKRAIL_SERVER_ID) ?? null
    // `/v1/mcp` enforces ADR-0021 policy itself and hides denied tools from its own `tools/list`.
    // When a caller directly or via meta-dispatcher invokes an unlisted `checkrail` tool, evaluate
    // `ctx.policy` locally without ever executing `checkrailClient.callTool` (so truncated or
    // unlisted write tools can never run via `call_read_tool` or direct calls).
    const resolveUnlistedCheckrailRefusal = (exposedName: string) => {
      if (!checkrailClient || !ctx.policy) return null
      const target = ctx.prefixed
        ? splitToolName(exposedName)
        : { serverId: CHECKRAIL_SERVER_ID, toolName: exposedName }
      if (!target || target.serverId !== CHECKRAIL_SERVER_ID || !target.toolName) return null
      if (policyDenies(ctx.policy, CHECKRAIL_SERVER_ID, { name: target.toolName })) {
        return refuseByPolicy(CHECKRAIL_SERVER_ID, target.toolName, ctx)
      }
      return null
    }
    const call: CallTool = (tool, args, request) =>
      // The API records checkrail calls itself, with the Agent Client and grant.
      callAndRecord(clients.get(tool.serverId)!, tool.serverId, tool.upstreamName, args, tool.serverId === CHECKRAIL_SERVER_ID ? { ...ctx, recordToolCall: () => {} } : ctx, request)
    // tools/list keeps registration order. list_servers, the meta-tools, per-server lists,
    // the skill tools and connect_account come first, so a client that truncates from the end keeps the way to the rest.
    if (overflow) {
      if (ctx.prefixed) registerListServers(server, registered, all, notLinked.map((s) => s.upstream.id))
      registerMetaTools(server, registered, all, denied, call, resolveUnlistedCheckrailRefusal, ctx)
      if (ctx.prefixed) registerServerLists(server, registered, all, serversWithListTool)
    }
    // Only on the aggregated endpoint, where every upstream tool name has a `__`: these two cannot collide.
    orgSkills?.registerTools(server)
    for (const { upstream, availability } of notLinked) {
      const name = ctx.prefixed ? `${upstream.id}${TOOL_SEPARATOR}${NOT_LINKED_TOOL}` : NOT_LINKED_TOOL
      registerToolSafe(registered, name, () =>
        server.registerTool(
          name,
          {
            description: `Your ${upstream.id} account is not linked to CheckRail yet, so its tools are not available. Call this to get the link that connects it.`,
            inputSchema: z.object({}),
          },
          async () => {
            // Activity's "account not linked" outcome: metadata only, like every InvocationEvent.
            ctx.recordToolCall({
              mcpServerId: upstream.id,
              toolName: NOT_LINKED_TOOL,
              startedAt: new Date().toISOString(),
              durationMs: 0,
              status: 'not_linked',
              errorClass: availability.kind === 'not_linked' ? availability.reason : undefined,
              clientTarget: ctx.ingress.clientTarget,
              protocolEra: ctx.ingress.protocolEra,
              protocolVersion: ctx.ingress.protocolVersion,
              route: ctx.ingress.route,
              fallbackReason: ctx.ingress.fallbackReason,
            })
            return {
              isError: true,
              content: [{ type: 'text' as const, text: notLinkedText(upstream.id, availability.kind === 'not_linked' ? availability.reason : undefined) }],
            }
          },
        ),
      )
    }
    for (const tool of tools) {
      registerToolSafe(registered, tool.name, () =>
        server.registerTool(
          tool.name,
          { description: tool.description, inputSchema: inputSchemaFor(tool.inputSchema), annotations: tool.annotations },
          (args, request) => call(tool, args, request),
        ),
      )
    }
    for (const { name, serverId, toolName } of denied) {
      if (called === name) registerBlockedTool(server, name, serverId, toolName, ctx, registered)
    }
    if (called && checkrailClient && !registered.has(called)) {
      const target = ctx.prefixed ? splitToolName(called) : { serverId: CHECKRAIL_SERVER_ID, toolName: called }
      if (target?.serverId === CHECKRAIL_SERVER_ID && target.toolName) {
        registerToolSafe(registered, called, () =>
          server.registerTool(called, { inputSchema: z.looseObject({}) }, async () => {
            const refused = resolveUnlistedCheckrailRefusal(called)
            return refused ?? toolError(`Unknown tool ${called}.`)
          }),
        )
      }
    }
    return server
  }
}

const toolError = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })

/** Name and description only. Schemas come from find_tools, so a directory of 100 tools stays small. */
const toolSummary = (tool: AggregatedTool) => ({
  name: tool.name,
  description: tool.description,
})

const toolDetail = (tool: AggregatedTool) => ({
  ...toolSummary(tool),
  inputSchema: tool.inputSchema,
  callWith: isReadOnly(tool) ? CALL_READ_TOOL : CALL_TOOL,
})

/** Directory: each server and the tools it supports, without schemas. `{server}__list` returns one server. */
function registerListServers(server: McpServer, registered: Set<string>, all: AggregatedTool[], notLinked: string[]): void {
  const byServer = new Map<string, AggregatedTool[]>()
  for (const tool of all) {
    const list = byServer.get(tool.serverId) ?? []
    list.push(tool)
    byServer.set(tool.serverId, list)
  }
  registerToolSafe(registered, LIST_SERVERS, () =>
    server.registerTool(
      LIST_SERVERS,
      {
        description: `Every server and the tools it supports: name and description only, no input schema. A server you have not linked includes how to connect it. To run a tool, call ${FIND_TOOLS} with its exact name, then the dispatcher that result names.`,
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async () => ({
        content: [{
          type: 'text' as const,
          text: JSON.stringify([
            ...[...byServer].map(([id, tools]) => ({ server: id, tools: tools.map(toolSummary) })),
            ...notLinked.map((id) => ({ server: id, status: 'not_linked', connect: `${id}${TOOL_SEPARATOR}${NOT_LINKED_TOOL}` })),
          ]),
        }],
      }),
    ),
  )
}

/**
 * ADR-0024: find and call the allowed tools that did not fit the list. Both
 * dispatchers resolve only within `all`, the policy-filtered set, and forward
 * through `call`, so policy, InvocationEvents and checkrail confirmations are
 * those of the real tool.
 */
function registerMetaTools(
  server: McpServer,
  registered: Set<string>,
  all: AggregatedTool[],
  denied: { name: string; serverId: string; toolName: string }[],
  call: CallTool,
  resolveUnlistedCheckrailRefusal: (exposedName: string) => ReturnType<typeof refuseByPolicy> | null,
  ctx: OrgEndpointContext,
): void {
  const byName = new Map(all.map((t) => [t.name, t]))
  const serverIds = [...new Set(all.map((t) => t.serverId))].join(', ')
  registerToolSafe(registered, FIND_TOOLS, () =>
    server.registerTool(
      FIND_TOOLS,
      {
        description: `Look up a tool by its exact name, or search by keywords (servers: ${serverIds}). Returns up to ${FIND_LIMIT} matches, each with its input schema and callWith ("${CALL_READ_TOOL}" or "${CALL_TOOL}"). This is the only way to get a schema. Then call that dispatcher with the same name and arguments.`,
        inputSchema: z.object({ query: z.string().min(1).describe('The exact tool name from list_servers, or keywords such as "create issue".') }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ query }) => {
        const hits = findTools(all, query)
        const text = hits.length
          ? JSON.stringify(hits.map(toolDetail))
          : `No tools match "${query}". Try other words, or ${LIST_SERVERS}. Servers: ${serverIds}.`
        return { content: [{ type: 'text' as const, text }] }
      },
    ),
  )
  const inputSchema = z.object({
    name: z.string().describe(`The tool name exactly as ${FIND_TOOLS} returned it.`),
    arguments: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments, matching its input schema."),
  })
  const dispatch =
    (readOnly: boolean) =>
    async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }, request: ServerContext) => {
      const tool = byName.get(name)
      if (tool && (!readOnly || isReadOnly(tool))) return call(tool, args ?? {}, request)
      if (tool) return toolError(`${name} is not marked read-only by its server. Run it with ${CALL_TOOL}.`)
      const refused = denied.find((d) => d.name === name)
      if (refused) return refuseByPolicy(refused.serverId, refused.toolName, ctx)
      const checkrailRefused = resolveUnlistedCheckrailRefusal(name)
      if (checkrailRefused) return checkrailRefused
      return toolError(`Unknown tool ${name}. Call ${FIND_TOOLS} to search the tools available here.`)
    }
  registerToolSafe(registered, CALL_READ_TOOL, () =>
    server.registerTool(
      CALL_READ_TOOL,
      {
        description: `Run a read-only tool that ${FIND_TOOLS} returned with callWith "${CALL_READ_TOOL}". Refuses tools that can change anything.`,
        inputSchema,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      dispatch(true),
    ),
  )
  registerToolSafe(registered, CALL_TOOL, () =>
    server.registerTool(
      CALL_TOOL,
      {
        description: `Run any tool that ${FIND_TOOLS} returned, including ones that create, change or delete. If its result asks you to call it again (for example with a confirmToken once the user agrees), do that through ${CALL_TOOL} with the same name.`,
        inputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      },
      dispatch(false),
    ),
  )
}

/** One read-only `{server}__list` per server: every allowed tool on that server, name and description only. */
function registerServerLists(
  server: McpServer,
  registered: Set<string>,
  all: AggregatedTool[],
  serversWithListTool: ReadonlySet<string>,
): void {
  const byServer = new Map<string, AggregatedTool[]>()
  for (const tool of all) {
    const list = byServer.get(tool.serverId) ?? []
    list.push(tool)
    byServer.set(tool.serverId, list)
  }
  for (const [serverId, tools] of byServer) {
    // Avoid colliding with an upstream tool literally named `list` (reachable via list_servers / find_tools / call_tool).
    if (serversWithListTool.has(serverId)) continue
    const name = serverListName(serverId)
    registerToolSafe(registered, name, () =>
      server.registerTool(
        name,
        {
          description: `Every ${serverId} tool: name and description only, no input schema. To run one, call ${FIND_TOOLS} with its exact name, then the dispatcher that result names.`,
          inputSchema: z.object({}),
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async () => ({ content: [{ type: 'text' as const, text: JSON.stringify(tools.map(toolSummary)) }] }),
      ),
    )
  }
}

/**
 * The "link your account" tool error (ADR-0020 §4). claude.ai hands a 200 tool
 * error to the model as text, so it is written for the model to relay the link.
 * The link carries no token, like the ADR-0014 deep link.
 */
export function notLinkedText(serverId: string, reason: 'not_linked' | 'not_configured' | 'disabled' = 'not_linked'): string {
  if (reason === 'not_configured') {
    return `CheckRail could not sign in to ${serverId} for your organization: its sign-in is not set up yet, or the provider refused it. Tell the user to ask their CheckRail admin to check Connectors → ${serverId} → Sign-in.`
  }
  if (reason === 'disabled') {
    return `Account linking is not enabled on this CheckRail deployment, so ${serverId} cannot be used here. Tell the user to ask their CheckRail admin.`
  }
  const link = `${env.adminUrl}/link/${encodeURIComponent(serverId)}`
  return `Link your ${serverId} account to continue. Give the user this link exactly as written: ${link} — they open it, approve access once, and then ask you to try again.`
}

/** Brokered credentials for every broker-managed (`oauth`, `client_credentials`, `static_headers`) server this request reaches: linked ones become remote. */
export async function withBrokeredTokens(principal: { organizationId: string; memberId: string }, servers: OrgServer[]): Promise<OrgServer[]> {
  return Promise.all(
    servers.map(async (server) => {
      if (server.availability.kind !== 'not_linked') return server
      const token = await brokeredToken(principal.organizationId, principal.memberId, server.upstream).catch((error) => {
        console.warn(`[gateway] broker failed for ${server.upstream.id}:`, error instanceof Error ? error.message : error)
        // Org-shared credentials are the admin's to fix: never send members to a link page that cannot help.
        const orgShared = server.upstream.auth?.type === 'static_headers' || server.upstream.auth?.type === 'client_credentials'
        return { kind: 'not_linked', reason: orgShared ? 'not_configured' : 'not_linked' } as const
      })
      if (token.kind !== 'linked') return { ...server, availability: { kind: 'not_linked', reason: token.reason } }
      const authHeaders = token.headers ?? { authorization: `Bearer ${token.accessToken}` }
      return {
        upstream: { ...server.upstream, headers: { ...server.upstream.headers, ...authHeaders } },
        availability: { kind: 'remote' },
      }
    }),
  )
}

/** Pick the servers a request needs: a prefixed tools/call, direct or through a dispatcher, reaches only its own server; a skill request, none. */
export function serversForRequest(servers: OrgServer[], body: unknown, prefixed: boolean): OrgServer[] {
  if (prefixed && isSkillRequest(body)) return []
  const called = prefixed ? (dispatchedToolName(body) ?? calledToolName(body)) : undefined
  if (!called) return servers
  const target = splitToolName(called)
  return target ? servers.filter((s) => s.upstream.id === target.serverId) : servers
}

/** Map an authenticated Org endpoint principal to its verified policy caller, or null when unattributed (Device JWT). */
export function orgCallerFromPrincipal(
  principal: Pick<OrgPrincipal, 'oauthClientId' | 'clientTarget' | 'redirectUri' | 'apiKeyId'>,
) {
  if (principal.oauthClientId) {
    return {
      clientId: principal.oauthClientId,
      clientTarget: principal.clientTarget ?? null,
      redirectUri: principal.redirectUri ?? null,
    }
  }
  if (principal.apiKeyId) {
    return { clientId: API_KEY_CLIENT_ID }
  }
  return null
}

/**
 * Serve one Org endpoint request: the aggregated endpoint (serverId null) or a
 * single assigned server. Dual-era, stateless, like the device ingress.
 */
export async function handleOrgEndpoint(
  c: Context,
  principal: OrgPrincipal,
  serverId: string | null,
): Promise<Response> {
  const raw = c.req.raw
  const text = raw.method === 'POST' ? await raw.text() : ''
  let parsedBody: unknown
  try {
    parsedBody = text ? JSON.parse(text) : undefined
  } catch {
    parsedBody = undefined
  }
  if (Array.isArray(parsedBody)) {
    return c.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC batch requests are not supported' } },
      400,
    )
  }

  const resolved = await resolveOrgServers(principal.organizationId, principal.memberId)
  if (!resolved) return c.json({ error: 'access_revoked' }, 401)
  // The seeded CheckRail Admins bundle's direct entry gives way to the built-in server.
  // Device JWTs cannot reach the API; Devices use the bundle.
  const all = resolved.servers.filter((s) => s.upstream.id !== CHECKRAIL_SERVER_ID)
  const authorization = c.req.header('authorization')
  // An OAuth token or a Member API key: the API re-checks either one (ADR-0023, ADR-0025).
  if ((principal.grantId || principal.apiKeyId) && authorization && (await hasProductRole(principal.memberId))) {
    all.push(checkrailServer(authorization))
  }
  let servers = all
  if (serverId) {
    const server = all.find((s) => s.upstream.id === serverId)
    if (!server) return c.json({ error: 'unknown_mcp_server' }, 404)
    if (server.availability.kind === 'unavailable') {
      return c.json({ error: 'mcp_server_unavailable', detail: server.availability.reason }, 404)
    }
    servers = [server]
  }
  const unavailable = servers.flatMap((s) =>
    s.availability.kind === 'unavailable' ? [{ id: s.upstream.id, reason: s.availability.reason }] : [],
  )

  const request = new Request(raw.url, { method: raw.method, headers: raw.headers, body: text || undefined })
  const ingress = await ingressMetadataFromRequest(
    request.clone(),
    principal.deviceId ? 'cloud' : 'hosted',
    parsedBody,
  )
  // A hosted client's self-declared Client Target means nothing; the verified client is recorded instead.
  if (!principal.deviceId) ingress.clientTarget = undefined

  const caller = orgCallerFromPrincipal(principal)
  const targetServers = serversForRequest(servers, parsedBody, serverId === null)
  const pinnedServerIds = targetServers
    .filter((s) => s.availability.kind !== 'unavailable' && s.upstream.id !== CHECKRAIL_SERVER_ID)
    .map((s) => s.upstream.id)
  const [policy, pinnedAnnotations, skills] = await Promise.all([
    loadToolPolicy(policyStore, { organizationId: principal.organizationId, memberId: principal.memberId, caller }),
    loadPinnedToolAnnotations(catalogPinStore, principal.organizationId, pinnedServerIds),
    // Hosted Members on the aggregated endpoint only: the CheckRail Agent already installs the packs on a Device.
    serverId === null && !principal.deviceId && authorization ? loadAssignedSkills(principal.organizationId, resolved.skillPackRefs) : null,
  ])
  const upstreamClients: Client[] = []
  let finished = false
  const trackClient = (client: Client) => {
    if (finished) void client.close().catch(() => {})
    else upstreamClients.push(client)
  }
  const handler = createMcpHandler(
    createOrgEndpointFactory({
      servers: await withBrokeredTokens(principal, targetServers),
      policy: { ...policy, calledTool: calledToolName(parsedBody), pinnedAnnotations },
      unavailable,
      prefixed: serverId === null,
      ingress,
      skills: skills && authorization ? { skills, fetchFile: apiFileReader(authorization) } : undefined,
      onUpstreamClient: trackClient,
      recordToolCall: (event) => {
        void emitInvocationEvents(principal, [event]).catch((err) =>
          console.error('[gateway] event emit failed:', err),
        )
      },
      recordCatalog: (mcpServerId, tools) =>
        void toolCatalog.record({ organizationId: principal.organizationId, mcpServerId, proxyMode: 'cloud_gateway', tools, firstSeenIsChange: true }),
    }),
    { legacy: 'stateless', onerror: (error) => console.warn('[gateway] org endpoint handler error:', error) },
  )
  try {
    return await normalizeMcpResponse(await handler.fetch(request, parsedBody === undefined ? {} : { parsedBody }))
  } finally {
    finished = true
    await Promise.all(upstreamClients.map((client) => client.close().catch(() => {})))
  }
}
