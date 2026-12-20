// Official MCP Registry proxy (registry.modelcontextprotocol.io). Shared by the CheckRail
// MCP Server's search_mcp_registry tool and task 15's authoring grounding.
// Metadata only: we never fetch or run a package, and never forward a credential.

const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers'
const TIMEOUT_MS = 8_000
const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX = 200

export interface McpRegistryEntry {
  name: string
  description: string | null
  version: string | null
  repositoryUrl: string | null
  /** Installable packages (stdio unless the package says otherwise). */
  packages: {
    registryType: string
    identifier: string
    version: string | null
    runtimeHint: string | null
    transport: string
    environmentVariables: { name: string; isSecret: boolean; isRequired: boolean }[]
  }[]
  /** Hosted endpoints. Header names only — templated values are dropped. */
  remotes: { type: string; url: string; headerNames: string[] }[]
}

type RawServer = {
  name?: string
  description?: string
  version?: string
  repository?: { url?: string }
  packages?: {
    registryType?: string
    identifier?: string
    version?: string
    runtimeHint?: string
    transport?: { type?: string }
    environmentVariables?: { name?: string; isSecret?: boolean; isRequired?: boolean }[]
  }[]
  remotes?: { type?: string; url?: string; headers?: { name?: string }[] }[]
}

export function normalizeRegistryServer(server: RawServer): McpRegistryEntry | null {
  if (!server.name) return null
  return {
    name: server.name,
    description: server.description ?? null,
    version: server.version ?? null,
    repositoryUrl: server.repository?.url ?? null,
    packages: (server.packages ?? [])
      .filter((p) => p.identifier)
      .map((p) => ({
        registryType: p.registryType ?? 'unknown',
        identifier: p.identifier!,
        version: p.version ?? null,
        runtimeHint: p.runtimeHint ?? null,
        transport: p.transport?.type ?? 'stdio',
        environmentVariables: (p.environmentVariables ?? [])
          .filter((e) => e.name)
          .map((e) => ({ name: e.name!, isSecret: e.isSecret === true, isRequired: e.isRequired === true })),
      })),
    remotes: (server.remotes ?? [])
      .filter((r) => r.url)
      .map((r) => ({
        type: r.type ?? 'streamable-http',
        url: r.url!,
        headerNames: (r.headers ?? []).map((h) => h.name).filter((n): n is string => Boolean(n)),
      })),
  }
}

const cache = new Map<string, { at: number; value: McpRegistryEntry[] }>()

/** Latest version of each server matching `query` (substring on the registry name). */
export async function searchMcpRegistry(
  query: string,
  limit = 20,
  fetchImpl: typeof fetch = fetch,
): Promise<McpRegistryEntry[]> {
  const key = `${query.trim().toLowerCase()}|${limit}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value

  const url = new URL(REGISTRY_URL)
  url.searchParams.set('version', 'latest')
  url.searchParams.set('limit', String(limit))
  if (query.trim()) url.searchParams.set('search', query.trim())
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`MCP Registry returned ${res.status}`)
  const body = (await res.json()) as { servers?: { server?: RawServer }[] }
  const value = (body.servers ?? [])
    .map((s) => (s.server ? normalizeRegistryServer(s.server) : null))
    .filter((s): s is McpRegistryEntry => s !== null)

  // ponytail: naive bounded cache (drop everything when full); swap for an LRU if hit rates matter.
  if (cache.size >= CACHE_MAX) cache.clear()
  cache.set(key, { at: Date.now(), value })
  return value
}
