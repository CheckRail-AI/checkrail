import { Client, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client'
import {
  fromJsonSchema,
  isInputRequiredResult,
  type JsonSchemaType,
  type jsonSchemaValidator,
  McpServer,
  type McpServerFactory,
  type ServerContext,
  type Transport,
} from '@modelcontextprotocol/server'
import {
  deduplicateUpstreamTools,
  effectiveToolAnnotations,
  evaluateToolPolicy,
  mergeEffectiveAnnotations,
  offByDefault,
  POLICY_BLOCKED_TEXT,
  type AdvertisedTool,
  type PinnedToolAnnotations,
  type PolicyRule,
  type PolicySubject,
} from '@checkrail-ai/mcp-governance'
import { z } from 'zod'
import { answersAlways, listsPartially, withApprovals, withoutAlways } from '../upstream/approvals.js'
import type { UpstreamConfig } from '../upstream/resolve.js'
import { assertSafeUpstreamUrl, isLoopbackHost, UpstreamUrlBlockedError } from '../upstream/ssrf.js'
import { connectorHostHeaders } from '../upstream/connector-host.js'
import { env } from '../env.js'
import { forwardViaTunnel } from '../tunnel/registry.js'
import type { InvocationEventInput } from '../events/emit.js'
import type { McpIngressMetadata } from './telemetry.js'
import { eventStatusFromCallResult } from './telemetry.js'
import { TunnelRpcTransport, UnaryHttpTransport } from './unary-transport.js'

export interface ProxyFactoryContext {
  upstream: UpstreamConfig
  deviceId: string
  routeViaDevice: boolean
  ingress: McpIngressMetadata
  recordToolCall: (event: InvocationEventInput) => void
  /** Hand the upstream's tools/list to catalog capture (ADR-0015); fire and forget. */
  recordCatalog?: (tools: AdvertisedTool[]) => void
  /** Optional hook so the request lifecycle can close connected upstream clients in `finally`. */
  onUpstreamClient?: (client: Client) => void
  policy?: ToolPolicyContext
}

/** Tool policy for one request (ADR-0021): the rules, who is calling, and the tool a tools/call names. */
export interface ToolPolicyContext {
  rules: PolicyRule[]
  subject: PolicySubject
  calledTool?: string
  /** Catalog-pinned annotations per server -> tool name to prevent live annotation rug-pulls. */
  pinnedAnnotations?: Record<string, Record<string, PinnedToolAnnotations>>
}

export function lookupPinnedAnnotations(
  pinnedAnnotations: Record<string, Record<string, PinnedToolAnnotations>> | undefined,
  mcpServerId: string,
  toolName: string,
): PinnedToolAnnotations | undefined {
  if (!pinnedAnnotations || !Object.hasOwn(pinnedAnnotations, mcpServerId)) return undefined
  const byTool = pinnedAnnotations[mcpServerId]
  if (!byTool || !Object.hasOwn(byTool, toolName)) return undefined
  return byTool[toolName]
}

export function policyDenies(policy: ToolPolicyContext | undefined, mcpServerId: string, tool: AdvertisedTool, serverUrl?: string): boolean {
  if (!policy) return false
  const pinned = lookupPinnedAnnotations(policy.pinnedAnnotations, mcpServerId, tool.name)
  const annotations = effectiveToolAnnotations(tool.annotations, pinned)
  return evaluateToolPolicy(policy.rules, mcpServerId, { name: tool.name, annotations, offByDefault: offByDefault(serverUrl, tool.name) }, policy.subject).effect === 'deny'
}

/** Guard McpServer.registerTool against duplicate or colliding names so one bad upstream never crashes the request. */
export function registerToolSafe(registered: Set<string>, name: string, register: () => void): boolean {
  if (registered.has(name)) return false
  registered.add(name)
  register()
  return true
}

/**
 * A denied tool is left out of tools/list. Only when this request calls it by
 * name is a stub registered, so the client gets a tool error rather than
 * "unknown tool", and the refusal is recorded as `denied`.
 */
export function registerBlockedTool(
  server: McpServer,
  exposedName: string,
  mcpServerId: string,
  toolName: string,
  ctx: Pick<ProxyFactoryContext, 'ingress' | 'recordToolCall'>,
  registered?: Set<string>,
): void {
  const register = () =>
    server.registerTool(exposedName, { inputSchema: z.looseObject({}) }, async () =>
      refuseByPolicy(mcpServerId, toolName, ctx),
    )
  if (registered) {
    registerToolSafe(registered, exposedName, register)
    return
  }
  register()
}

/** Record a policy refusal as `denied` and return the tool error; the upstream never sees the call. */
export function refuseByPolicy(mcpServerId: string, toolName: string, ctx: Pick<ProxyFactoryContext, 'ingress' | 'recordToolCall'>) {
  ctx.recordToolCall({
    mcpServerId,
    toolName,
    startedAt: new Date().toISOString(),
    durationMs: 0,
    status: 'denied',
    errorClass: 'tool_policy',
    clientTarget: ctx.ingress.clientTarget,
    protocolEra: ctx.ingress.protocolEra,
    protocolVersion: ctx.ingress.protocolVersion,
    route: ctx.ingress.route,
    fallbackReason: ctx.ingress.fallbackReason,
  })
  return { isError: true, content: [{ type: 'text' as const, text: POLICY_BLOCKED_TEXT }] }
}

/**
 * Policy can deny every tool; an McpServer with none registered answers
 * tools/list with "method not found". Registering and removing one installs the handlers.
 */
export function ensureToolHandlers(server: McpServer): void {
  server.registerTool('checkrail_none', { inputSchema: z.object({}) }, async () => ({ content: [] })).remove()
}

/** Reject cleartext non-loopback http: upstreams in production whenever credentials or gateway tokens are sent. */
export function assertUpstreamTransportSecurity(url: URL, hasCredentials: boolean): void {
  if (
    hasCredentials &&
    process.env.NODE_ENV === 'production' &&
    url.protocol === 'http:' &&
    !isLoopbackHost(url.hostname)
  ) {
    throw new UpstreamUrlBlockedError('credentials require https upstream url in production')
  }
}

export async function connectUpstream(
  upstream: UpstreamConfig,
  deviceId: string,
  routeViaDevice: boolean,
): Promise<{ client: Client; transport: Transport }> {
  const client = new Client(
    { name: 'checkrail-gateway', version: '0.1.0' },
    {
      jsonSchemaValidator: passThroughValidator,
      // Prompts exist on 2026-07-28 only. Never auto-fulfilled: the answer is the user's, relayed by callAndRecord.
      ...(upstream.relayApprovals
        ? { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } }, inputRequired: { autoFulfill: false } }
        : {}),
    },
  )
  let transport: Transport

  if (routeViaDevice) {
    transport = new TunnelRpcTransport(upstream.id, (serverId, body) =>
      forwardViaTunnel(deviceId, serverId, body),
    )
  } else {
    const rawUrl = upstream.url
    if (!rawUrl) throw new Error(`http server ${upstream.id} missing url`)
    const { url, pinnedAddress } = await assertSafeUpstreamUrl(rawUrl)
    const chHeaders = await connectorHostHeaders(url, { origin: env.connectorHostUrl, secret: env.connectorHostSecret })
    const hasCredentials =
      Object.keys(chHeaders).length > 0 ||
      Object.keys(upstream.headers).length > 0 ||
      upstream.auth?.type === 'oauth' ||
      upstream.auth?.type === 'client_credentials' ||
      upstream.auth?.type === 'static_headers'
    assertUpstreamTransportSecurity(url, hasCredentials)
    const headers = { ...upstream.headers, ...chHeaders }
    transport = new UnaryHttpTransport(url.toString(), headers, pinnedAddress)
  }

  try {
    await client.connect(transport)
  } catch (error) {
    await transport.close().catch(() => {})
    throw error
  }
  return { client, transport }
}

/** Per-upstream tool cap (allowed tools) to bound schema conversion per request. */
export const DEFAULT_MAX_TOOLS_PER_UPSTREAM = 500

export function maxToolsPerUpstream(): number {
  const raw = process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM?.trim()
  if (!raw) return DEFAULT_MAX_TOOLS_PER_UPSTREAM
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_TOOLS_PER_UPSTREAM
}

/**
 * Tools per upstream listing that catalog capture (ADR-0015) records. Higher than the
 * serving cap, so tools past that are not recorded as removed, but bounded: capture
 * upserts one row per new tool in one transaction.
 */
export const MAX_CATALOG_TOOLS = 5_000

/** The part of a listing catalog capture records; logs when a listing is longer. */
export function catalogTools<T>(serverId: string, tools: T[]): T[] {
  if (tools.length <= MAX_CATALOG_TOOLS) return tools
  console.warn(`[gateway] upstream ${serverId} lists ${tools.length} tools; catalog capture records the first ${MAX_CATALOG_TOOLS}`)
  return tools.slice(0, MAX_CATALOG_TOOLS)
}

export function createProxyFactory(ctx: ProxyFactoryContext): McpServerFactory {
  return async () => {
    const server = new McpServer({
      name: 'checkrail-gateway',
      version: '0.1.0',
    })
    const upstream = ctx.ingress.canApprove ? withApprovals(ctx.upstream) : ctx.upstream
    const { client } = await connectUpstream(
      upstream,
      ctx.deviceId,
      ctx.routeViaDevice,
    )
    ctx.onUpstreamClient?.(client)
    const { tools } = await client.listTools()
    // Captured before the serving cap, so tools past it are not seen as removed (bounded by MAX_CATALOG_TOOLS).
    if (!listsPartially(upstream)) ctx.recordCatalog?.(catalogTools(ctx.upstream.id, tools))
    const { unique, duplicateNames, duplicates } = deduplicateUpstreamTools(tools)
    if (duplicateNames.length > 0) {
      console.warn(`[gateway] upstream ${ctx.upstream.id} advertised duplicate tool name(s): ${duplicateNames.join(', ')}; dropping fail-closed`)
    }
    ensureToolHandlers(server)
    const registered = new Set<string>()

    // Policy before the cap, as on the Org endpoint: denied tools never take a slot (ADR-0021).
    // The cap bounds the per-request schema conversion below.
    const cap = maxToolsPerUpstream()
    let allowed = 0
    for (const tool of unique) {
      if (policyDenies(ctx.policy, ctx.upstream.id, tool, ctx.upstream.url)) {
        if (ctx.policy!.calledTool === tool.name) registerBlockedTool(server, tool.name, ctx.upstream.id, tool.name, ctx, registered)
        continue
      }
      if (++allowed > cap) continue
      const pinned = lookupPinnedAnnotations(ctx.policy?.pinnedAnnotations, ctx.upstream.id, tool.name)
      const annotations = mergeEffectiveAnnotations(tool.annotations, pinned)
      registerToolSafe(registered, tool.name, () =>
        server.registerTool(
          tool.name,
          {
            description: tool.description,
            inputSchema: inputSchemaFor(tool.inputSchema),
            ...(annotations ? { annotations } : {}),
          },
          (args, call) => callAndRecord(client, ctx.upstream.id, tool.name, args, ctx, call),
        ),
      )
    }
    if (allowed > cap) console.warn(`[gateway] upstream ${ctx.upstream.id} truncated from ${allowed} to ${cap} allowed tools`)
    const calledTool = ctx.policy?.calledTool
    if (calledTool && duplicates.some((tool) => tool.name === calledTool && policyDenies(ctx.policy, ctx.upstream.id, tool, ctx.upstream.url))) {
      registerBlockedTool(server, calledTool, ctx.upstream.id, calledTool, ctx, registered)
    }

    return server
  }
}

/**
 * Upstream tool schemas are untrusted: the SDK's default validator compiles each one
 * into a process-wide Ajv cache that grows on every request, and an upstream `pattern`
 * like `^(a+)+$` blocks the event loop for every tenant. The gateway only forwards
 * arguments and results; the upstream server and the calling client validate them.
 */
export const passThroughValidator = {
  getValidator: () => (data: unknown) => ({ valid: true, data, errorMessage: undefined }),
} as jsonSchemaValidator

export function inputSchemaFor(schema: unknown) {
  return schema
    ? fromJsonSchema<Record<string, unknown>>(schema as JsonSchemaType, passThroughValidator)
    : z.object({})
}

export const APPROVAL_UNSUPPORTED_TEXT =
  'Not done: this action needs the user to approve it in a prompt, and this AI app cannot show one. Do it in the service itself, or from an app that shows approval prompts.'

export const APPROVAL_NOT_OFFERED_TEXT = 'Not done: "always allow" is not available through CheckRail. Ask again and approve this one action.'

/** Forward one tools/call upstream and record its InvocationEvent (metadata only, ADR-0004). */
export async function callAndRecord(
  client: Client,
  mcpServerId: string,
  toolName: string,
  args: Record<string, unknown>,
  ctx: Pick<ProxyFactoryContext, 'ingress' | 'recordToolCall'>,
  call?: Pick<ServerContext, 'mcpReq'>,
) {
  const startedAt = new Date().toISOString()
  const startMs = Date.now()
  const record = (status: 'ok' | 'error', errorClass?: string) =>
    ctx.recordToolCall({
      mcpServerId,
      toolName,
      startedAt,
      durationMs: Date.now() - startMs,
      status,
      errorClass,
      clientTarget: ctx.ingress.clientTarget,
      protocolEra: ctx.ingress.protocolEra,
      protocolVersion: ctx.ingress.protocolVersion,
      route: ctx.ingress.route,
      fallbackReason: ctx.ingress.fallbackReason,
    })
  try {
    // On the retry after a prompt: the user's answer and the upstream's own state, both untouched.
    const inputResponses = ctx.ingress.canApprove ? call?.mcpReq.inputResponses : undefined
    const requestState = ctx.ingress.canApprove ? call?.mcpReq.requestState<string>() : undefined
    // Never offered (withoutAlways), so an app that sends one made it up.
    if (answersAlways(inputResponses)) {
      record('error', 'approval_not_offered')
      return { isError: true, content: [{ type: 'text' as const, text: APPROVAL_NOT_OFFERED_TEXT }] }
    }
    const result = await client.callTool(
      {
        name: toolName,
        arguments: args,
        ...(inputResponses ? { inputResponses } : {}),
        ...(requestState !== undefined ? { requestState } : {}),
      } as Parameters<Client['callTool']>[0],
      { allowInputRequired: true },
    )
    // A prompt, not an outcome: the app shows it and calls again, and that call is the one recorded.
    if (isInputRequiredResult(result)) return withoutAlways(result)
    const { status, errorClass } = eventStatusFromCallResult(result)
    record(status, errorClass)
    return result
  } catch (error) {
    if (error instanceof ProtocolError && error.code === ProtocolErrorCode.MissingRequiredClientCapability) {
      record('error', 'approval_unsupported')
      return { isError: true, content: [{ type: 'text' as const, text: APPROVAL_UNSUPPORTED_TEXT }] }
    }
    record('error', 'upstream_error')
    throw error
  }
}
