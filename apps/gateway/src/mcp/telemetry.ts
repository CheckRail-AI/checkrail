import {
  isLegacyRequest,
  type ProtocolEra,
} from '@modelcontextprotocol/server'
import { declaresFormElicitation } from '../upstream/approvals.js'

export interface McpIngressMetadata {
  clientTarget?: string
  protocolEra: ProtocolEra
  protocolVersion?: string
  /** `hosted`: an Agent Client on the Org endpoint, with no Device (ADR-0019). */
  route: 'cloud' | 'device' | 'hosted'
  fallbackReason?: string
  /** The app can show its user an approval prompt for this request. */
  canApprove?: boolean
}

const CLIENT_TARGET_HEADER = 'x-checkrail-client-target'

export function clientTargetFromHeaders(
  headers: Headers | { get(name: string): string | null | undefined },
): string | undefined {
  const value = headers.get(CLIENT_TARGET_HEADER)
  return value && value.length > 0 ? value : undefined
}

export async function ingressMetadataFromRequest(
  request: Request,
  route: McpIngressMetadata['route'],
  parsedBody?: unknown,
): Promise<McpIngressMetadata> {
  const legacy = await isLegacyRequest(request, parsedBody)
  const protocolEra: ProtocolEra = legacy ? 'legacy' : 'modern'
  let protocolVersion = request.headers.get('mcp-protocol-version') ?? undefined
  let fallbackReason: string | undefined

  if (legacy && parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
    const params = (parsedBody as { method?: string; params?: { protocolVersion?: string } }).params
    if (
      (parsedBody as { method?: string }).method === 'initialize' &&
      typeof params?.protocolVersion === 'string'
    ) {
      protocolVersion = params.protocolVersion
    }
  }

  if (!legacy) {
    protocolVersion = protocolVersion ?? '2026-07-28'
  } else if (!protocolVersion) {
    fallbackReason = 'legacy_stateless_fallback'
  }

  const accept = request.headers.get('accept') ?? ''
  if (legacy && !accept.includes('text/event-stream')) {
    fallbackReason = fallbackReason ?? 'legacy_unary_accept'
  }

  return {
    clientTarget: clientTargetFromHeaders(request.headers),
    protocolEra,
    protocolVersion,
    route,
    fallbackReason,
    canApprove: !legacy && declaresFormElicitation(parsedBody),
  }
}

export function eventStatusFromCallResult(result: {
  isError?: boolean
  content?: unknown
}): { status: 'ok' | 'error'; errorClass?: string } {
  if (result.isError) return { status: 'error', errorClass: 'tool_error' }
  return { status: 'ok' }
}

export { CLIENT_TARGET_HEADER }
