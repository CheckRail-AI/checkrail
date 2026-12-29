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
