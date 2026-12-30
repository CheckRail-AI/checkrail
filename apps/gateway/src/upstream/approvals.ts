import { getSupportedElicitationModes, type ClientCapabilities } from '@modelcontextprotocol/client'
import type { UpstreamConfig } from './resolve.js'

/**
 * Google Workspace asks the user to approve sensitive calls (send, share, delete) through MCP form
 * elicitation. Each server has two addresses: /mcp/v1 with every tool, for hosts that can show the
 * prompt, and /mcp/v1self without the tools that always ask, for hosts that cannot.
 * https://developers.google.com/workspace/guides/mcp-elicitation
 * ponytail: matched by address; upgrade path is a connector setting once another vendor asks this way.
 */
const GOOGLE_WORKSPACE = /^(https:\/\/[a-z]+mcp\.googleapis\.com\/mcp\/v1)(self)?$/

const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'

/** The AI app declares, on this very request, that it can show its user a form (MCP 2026-07-28 only). */
export function declaresFormElicitation(body: unknown): boolean {
  const meta = (body as { params?: { _meta?: Record<string, unknown> } } | null | undefined)?.params?._meta
  const capabilities = meta?.[CAPABILITIES_KEY] as ClientCapabilities | undefined
  return getSupportedElicitationModes(capabilities?.elicitation).supportsFormMode
}

/** Reach a server that asks for approvals at its full address, relaying its prompts. Any other server is returned as is. */
export function withApprovals(upstream: UpstreamConfig): UpstreamConfig {
  const full = GOOGLE_WORKSPACE.exec(upstream.url ?? '')?.[1]
  return full ? { ...upstream, url: full, relayApprovals: true } : upstream
}

/** An address that leaves tools out: its listing must not reach the catalog, or it would retire the missing ones on every other call. */
export function listsPartially(upstream: Pick<UpstreamConfig, 'url'>): boolean {
  return Boolean(GOOGLE_WORKSPACE.exec(upstream.url ?? '')?.[2])
}

const ALWAYS = /^ALLOW_\w+_ALWAYS$/

/**
 * The prompt without Google's "always allow" choices. Google saves those per agent for 90 days, and every
 * AI app reaches Google through the same OAuth client here, so one given in one app might count in another.
 * ponytail: always left out; offer them again once a live test shows Google keeps the apps apart.
 */
export function withoutAlways<T extends object>(result: T): T {
  const copy = structuredClone(result) as T & {
    inputRequests?: Record<string, { params?: { requestedSchema?: { properties?: Record<string, Record<string, unknown>> } } }>
  }
  for (const request of Object.values(copy.inputRequests ?? {})) {
    for (const field of Object.values(request.params?.requestedSchema?.properties ?? {})) {
      const values = field.enum
      if (Array.isArray(values)) {
        const kept = (_: unknown, i: number) => !ALWAYS.test(String(values[i]))
        if (Array.isArray(field.enumNames)) field.enumNames = field.enumNames.filter(kept)
        field.enum = values.filter(kept)
      }
      for (const key of ['oneOf', 'anyOf']) {
        const options = field[key]
        if (Array.isArray(options)) field[key] = options.filter((o: { const?: unknown }) => !ALWAYS.test(String(o?.const)))
      }
    }
  }
  return copy
}

export function answersAlways(inputResponses: unknown): boolean {
  return Object.values(inputResponses ?? {}).some((r: { content?: Record<string, unknown> } | null) =>
    Object.values(r?.content ?? {}).some((v) => ALWAYS.test(String(v))),
  )
}
