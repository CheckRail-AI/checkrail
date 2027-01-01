import { API_KEY_CLIENT_ID } from '@checkrail-ai/mcp-governance/api-key'
import { orm } from '@checkrail-ai/database'

export interface InvocationEventInput {
  mcpServerId: string
  toolName: string
  startedAt: string
  durationMs: number
  /**
   * `denied`: refused by tool policy before reaching the upstream (ADR-0021).
   * `not_linked`: the Member's account for an `oauth` connector is not linked (ADR-0020 §4).
   */
  status: 'ok' | 'error' | 'denied' | 'not_linked'
  errorClass?: string
  clientTarget?: string
  protocolEra?: string
  protocolVersion?: string
  route?: string
  fallbackReason?: string
}

/**
 * Write InvocationEvent rows directly — metadata only (ADR-0004). Device traffic
 * is `cloud_gateway`; hosted Agent Clients on the Org endpoint have no Device
 * and no proxy mode, and carry the verified OAuth client and grant (or the Member API key) instead.
 */
export async function emitInvocationEvents(
  ctx: {
    organizationId: string
    deviceId: string | null
    memberId: string
    oauthClientId?: string | null
    grantId?: string | null
    apiKeyId?: string | null
  },
  events: InvocationEventInput[],
): Promise<void> {
  if (events.length === 0) return
  await orm.InvocationEvent.createAndCount(
    events.map((e) => ({
      organizationId: ctx.organizationId,
      deviceId: ctx.deviceId,
      memberId: ctx.memberId,
      // Member API key calls group under the `api_key` stand-in client in usage (ADR-0025).
      oauthClientId: ctx.oauthClientId ?? (ctx.apiKeyId ? API_KEY_CLIENT_ID : null),
      grantId: ctx.grantId ?? null,
      apiKeyId: ctx.apiKeyId ?? null,
      mcpServerId: e.mcpServerId,
      toolName: e.toolName,
      startedAt: new Date(e.startedAt),
      durationMs: e.durationMs,
      status: e.status,
      errorClass: e.errorClass ?? null,
      proxyMode: ctx.deviceId ? 'cloud_gateway' : null,
      clientTarget: e.clientTarget ?? null,
      protocolEra: e.protocolEra ?? null,
      protocolVersion: e.protocolVersion ?? null,
      route: e.route ?? null,
      fallbackReason: e.fallbackReason ?? null,
    })),
  )
}
