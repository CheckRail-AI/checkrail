import type { Client } from '@modelcontextprotocol/client'
import { connectorServer } from '@checkrail-ai/manifest-schema'
import { offByDefault, type AdvertisedTool } from '@checkrail-ai/mcp-governance'
import { UpstreamUrlBlockedError } from '../upstream/ssrf.js'
import { connectorDefinition, upstreamFromManifest, type UpstreamConfig } from '../upstream/resolve.js'
import { withApprovals } from '../upstream/approvals.js'
import type { BrokeredToken } from '../upstream/broker.js'
import type { McpServer as ConnectorRow } from '../../../api/src/generated/client.js'
import { connectWithin, ORG_TOOL_CAP } from './org-endpoint.js'
import { catalogTools, MAX_CATALOG_TOOLS } from './proxy-factory.js'
import { UpstreamHttpError } from './unary-transport.js'

/** Matches the Org endpoint's upstream timeout: GitHub's tools/list alone can take 11s. */
export const TEST_TIMEOUT_MS = 20_000
/** tools/list pages to follow before giving up; far past the Org endpoint cap. */
const MAX_PAGES = 10

export interface TestedTool {
  name: string
  description: string
  readOnlyHint: boolean | null
  destructiveHint: boolean | null
  /** Neither hint: annotation presets do not cover it (ADR-0021 §3). */
  unannotated: boolean
  offByDefault: boolean
}

export type ConnectorTestResult =
  | { status: 'ok'; tools: TestedTool[]; overCap: boolean; cap: number }
  | { status: 'not_linked'; reason: 'not_linked' | 'not_configured' | 'disabled' }
  | { status: 'error'; code: 'upstream_unauthorized' | 'unreachable' | 'not_mcp' | 'timeout' | 'credential_error'; message: string }

export interface ConnectorTestDeps {
  token(upstream: UpstreamConfig): Promise<BrokeredToken>
  connect(upstream: UpstreamConfig): Promise<Client>
  /** Store the listing: a silent baseline until the connector is enabled, change detection after. */
  record(tools: AdvertisedTool[], baseline: boolean): Promise<void>
}

const hint = (value: unknown) => (typeof value === 'boolean' ? value : null)

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref()),
  ])
}

/** Plain words for the admin, never the upstream's own error text (which may echo a URL with a secret in it). */
function classify(
  error: unknown,
  host: string,
  authType: ConnectorRow['authType'] = 'oauth',
  step = 'the connection',
): Extract<ConnectorTestResult, { status: 'error' }> {
  if (error instanceof UpstreamHttpError && (error.status === 401 || error.status === 403)) {
    const hint =
      authType === 'static_headers'
        ? 'Check the request headers and API key.'
        : authType === 'client_credentials'
          ? 'Check the client credentials and scopes.'
          : 'Check the OAuth app and the scopes it asks for, then link your account again.'
    return {
      status: 'error',
      code: 'upstream_unauthorized',
      message: `${host} refused the sign-in (HTTP ${error.status}). ${hint}`,
    }
  }
  if (error instanceof Error && error.message === 'timeout') {
    return { status: 'error', code: 'timeout', message: `${host} did not answer ${step} within ${TEST_TIMEOUT_MS / 1000} seconds.` }
  }
  if (error instanceof UpstreamUrlBlockedError) {
    return { status: 'error', code: 'unreachable', message: `${host} is not a public address CheckRail may call.` }
  }
  const code = (error as { code?: string; cause?: { code?: string } })?.cause?.code ?? (error as { code?: string })?.code
  if (code && /^(ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|EAI_AGAIN)$/.test(code)) {
    return { status: 'error', code: 'unreachable', message: `Could not reach ${host}.` }
  }
  if (error instanceof UpstreamHttpError) {
    return { status: 'error', code: 'not_mcp', message: `${host} answered HTTP ${error.status}, not as an MCP server. Check the URL.` }
  }
  return { status: 'error', code: 'not_mcp', message: `${host} did not answer as an MCP server. Check the URL and transport.` }
}

/**
 * "Test connection": initialize + tools/list against the
 * connector's upstream, using the testing Member's linked account (`oauth`) or
 * the org-shared credential (`client_credentials`, `static_headers`), and
 * nothing else: never tools/call, never arguments or results (ADR-0015).
 */
export async function testConnector(row: ConnectorRow, deps: ConnectorTestDeps): Promise<ConnectorTestResult> {
  let upstream = upstreamFromManifest(connectorServer(connectorDefinition(row)))
  const host = (() => {
    try {
      return new URL(row.url).host
    } catch {
      return row.url
    }
  })()
  if (row.authType === 'oauth' || row.authType === 'client_credentials' || row.authType === 'static_headers') {
    const orgShared = row.authType !== 'oauth'
    const credentialError = (detail: string) =>
      ({ status: 'error', code: 'credential_error', message: `CheckRail could not get a credential for ${host}: ${detail}` }) as const
    let token: BrokeredToken
    try {
      token = await deps.token(upstream)
    } catch {
      // Token endpoint down, refused the request, or stored values unreadable: never the provider's own text.
      return credentialError('the token request failed. Check the client ID, secret and token endpoint.')
    }
    if (token.kind !== 'linked') {
      // Org-shared credentials have no account to link: the admin fixes the setup.
      if (!orgShared) return { status: 'not_linked', reason: token.reason }
      return credentialError(
        token.reason === 'disabled'
          ? 'credential storage is off on this deployment (CHECKRAIL_CREDENTIAL_KEK).'
          : 'the provider refused the client credentials, or they are not set up.',
      )
    }
    const authHeaders = token.headers ?? { authorization: `Bearer ${token.accessToken}` }
    upstream = { ...upstream, headers: { ...upstream.headers, ...authHeaders } }
  }
  let tools: AdvertisedTool[] = []
  let step = 'the connection'
  let client: Awaited<ReturnType<ConnectorTestDeps['connect']>> | undefined
  try {
    // At the full address: the admin reviews, and writes tool rules for, every tool an app can reach.
    client = await connectWithin(deps.connect(withApprovals(upstream)), TEST_TIMEOUT_MS, 'timeout')
    step = 'the list of tools'
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await withTimeout(client.listTools(cursor ? { cursor } : undefined), TEST_TIMEOUT_MS)
      tools = tools.concat(result.tools)
      if (tools.length >= MAX_CATALOG_TOOLS) break
      cursor = result.nextCursor
      if (!cursor) break
    }
  } catch (error) {
    return classify(error, host, row.authType, step)
  } finally {
    // The transport holds the upstream session and its sockets. A connect that times out has no
    // client here yet; connectWithin closes it if it connects later.
    await client?.close?.().catch(() => {})
  }
  const cappedTools = catalogTools(row.slug, tools)
  await deps.record(cappedTools, row.status !== 'enabled')
  return {
    status: 'ok',
    tools: cappedTools.map((t) => {
      const readOnlyHint = hint(t.annotations?.readOnlyHint)
      const destructiveHint = hint(t.annotations?.destructiveHint)
      return {
        name: t.name,
        description: t.description ?? '',
        readOnlyHint,
        destructiveHint,
        unannotated: readOnlyHint === null && destructiveHint === null,
        offByDefault: offByDefault(row.url, t.name),
      }
    }),
    overCap: cappedTools.length > ORG_TOOL_CAP,
    cap: ORG_TOOL_CAP,
  }
}
