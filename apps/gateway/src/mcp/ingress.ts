import type { Client } from '@modelcontextprotocol/client'
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server'
import type { Context } from 'hono'
import { toolCatalog } from '../catalog.js'
import { emitInvocationEvents } from '../events/emit.js'
import type { DeviceContext } from '../middleware/device.js'
import { attributeDeviceCall, deviceAttributionDeps } from '../middleware/org.js'
import { headersUseKeychain, resolveUpstream, routeViaDevice, type UpstreamConfig } from '../upstream/resolve.js'
import { isTunnelConnected } from '../tunnel/registry.js'
import { env } from '../env.js'
import { createOrgEndpointFactory, withBrokeredTokens } from './org-endpoint.js'
import { calledToolName } from '@checkrail-ai/mcp-governance'
import { loadPinnedToolAnnotations, loadToolPolicy } from '@checkrail-ai/mcp-governance/policy-store'
import { catalogPinStore, policyStore } from '@checkrail-ai/database/governance'
import { createProxyFactory, type ToolPolicyContext } from './proxy-factory.js'
import { ingressMetadataFromRequest } from './telemetry.js'

/** A device-side RS's verified client token. No device path sends it today (the engine's loopback RS was removed). */
export const CLIENT_TOKEN_HEADER = 'x-checkrail-client-token'

/** Unwrap single-event SSE from legacy stateless SDK responses for plain JSON clients. */
export async function normalizeMcpResponse(response: Response): Promise<Response> {
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) return response

  const text = await response.text()
  const dataLine = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('data: '))
  if (!dataLine) {
    const body = response.status === 204 || response.status === 205 || response.status === 304 ? null : text
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }

  return new Response(dataLine.slice('data: '.length), {
    status: response.status,
    statusText: response.statusText,
    headers: { 'content-type': 'application/json' },
  })
}

function createHandlerForUpstream(
  c: Context,
  device: DeviceContext,
  upstream: UpstreamConfig,
  ingress: Awaited<ReturnType<typeof ingressMetadataFromRequest>>,
  attribution: { oauthClientId: string; grantId: string } | null,
  policy: ToolPolicyContext,
  onUpstreamClient: (client: Client) => void,
): McpHttpHandler {
  const viaDevice = routeViaDevice(upstream)
  return createMcpHandler(
    createProxyFactory({
      upstream,
      deviceId: device.deviceId,
      routeViaDevice: viaDevice,
      ingress: {
        ...ingress,
        route: viaDevice ? 'device' : 'cloud',
      },
      onUpstreamClient,
      recordToolCall: (event) => {
        void emitInvocationEvents({ ...device, ...attribution }, [event]).catch((err) =>
          console.error('[gateway] event emit failed:', err),
        )
      },
      recordCatalog: (tools) =>
        void toolCatalog.record({ organizationId: device.organizationId, mcpServerId: upstream.id, proxyMode: 'cloud_gateway', tools }),
      policy,
    }),
    {
      legacy: 'stateless',
      onerror: (error) => console.warn('[gateway] mcp handler error:', error),
    },
  )
}

export async function handleMcpIngress(c: Context, mcpServerId: string): Promise<Response> {
  const rawRequest = c.req.raw
  const parsedBody = rawRequest.method === 'POST' ? await rawRequest.clone().json().catch(() => undefined) : undefined
  if (Array.isArray(parsedBody)) {
    return c.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC batch requests are not supported' } },
      400,
    )
  }

  const device = c.get('device')
  const orgId = device.organizationId

  const resolved = await resolveUpstream(orgId, device.memberId, mcpServerId)
  if (!resolved) {
    return c.json({ error: 'unknown_mcp_server' }, 404)
  }
  // Brokered upstreams (`oauth`, `client_credentials`, and Connector `static_headers`): inject credentials from the cloud (ADR-0020), or return a tool error.
  const needsBroker =
    resolved.auth?.type === 'oauth' ||
    resolved.auth?.type === 'client_credentials' ||
    (resolved.auth?.type === 'static_headers' && !headersUseKeychain(resolved.auth))
  const [brokered] = needsBroker
    ? await withBrokeredTokens(device, [{ upstream: resolved, availability: { kind: 'not_linked' } }])
    : [{ upstream: resolved, availability: { kind: 'remote' as const } }]
  const upstream = brokered!.upstream

  if (routeViaDevice(upstream) && !isTunnelConnected(device.deviceId)) {
    return c.json({ error: 'tunnel_disconnected' }, 502)
  }

  const ingress = await ingressMetadataFromRequest(
    rawRequest,
    routeViaDevice(upstream) ? 'device' : 'cloud',
    parsedBody,
  )

  // A device-side RS may forward the client's verified token; a bad one is ignored, never recorded.
  const attribution = env.mcpOauthIssuer
    ? await attributeDeviceCall(c.req.header(CLIENT_TOKEN_HEADER), device, mcpServerId, deviceAttributionDeps).catch(() => null)
    : null
  if (attribution) ingress.clientTarget = attribution.clientTarget
  // ADR-0021: an unattributed call fails closed whenever any agent_client deny rule applies.
  const [policy, pinnedAnnotations] = await Promise.all([
    loadToolPolicy(policyStore, {
      organizationId: orgId,
      memberId: device.memberId,
      caller: attribution ? { clientId: attribution.oauthClientId, clientTarget: attribution.clientTarget } : null,
    }),
    loadPinnedToolAnnotations(catalogPinStore, orgId, [mcpServerId]),
  ])
  const calledTool = calledToolName(parsedBody)
  const upstreamClients: Client[] = []
  let finished = false
  const trackClient = (client: Client) => {
    if (finished) void client.close().catch(() => {})
    else upstreamClients.push(client)
  }
  const handler =
    brokered!.availability.kind === 'not_linked'
      ? createMcpHandler(
          createOrgEndpointFactory({
            servers: [brokered!],
            unavailable: [],
            prefixed: false,
            ingress,
            onUpstreamClient: trackClient,
            policy: { ...policy, calledTool, pinnedAnnotations },
            recordToolCall: (event) =>
              void emitInvocationEvents({ ...device, ...attribution }, [event]).catch((err) => console.error('[gateway] event emit failed:', err)),
          }),
          { legacy: 'stateless' },
        )
      : createHandlerForUpstream(c, device, upstream, ingress, attribution, { ...policy, calledTool, pinnedAnnotations }, trackClient)
  try {
    const sdkResponse = await handler.fetch(rawRequest)
    return await normalizeMcpResponse(sdkResponse)
  } finally {
    finished = true
    await Promise.all(upstreamClients.map((client) => client.close().catch(() => {})))
  }
}
