import { safeFetch } from '@checkrail-ai/credential-broker'

import { SKILL_NAME_RE } from './skill-meta.js'

const SKILLS_SEARCH_URL = 'https://skills.sh/api/search'
const CATALOG_TIMEOUT_MS = 10_000
const MAX_CATALOG_RESPONSE_BYTES = 512 * 1024
const CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 256
const MAX_QUERY_LENGTH = 200
const MAX_RESULTS = 50
const OWNER_REPO_SEG_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/

function isValidOwnerRepo(source: string): boolean {
  const parts = source.split('/')
  return (
    parts.length === 2 &&
    OWNER_REPO_SEG_RE.test(parts[0]!) &&
    OWNER_REPO_SEG_RE.test(parts[1]!)
  )
}

function formatValidCoord(source: string, skill: string): string | null {
  if (!isValidOwnerRepo(source) || !SKILL_NAME_RE.test(skill)) return null
  return `${source}@${skill}`
}

export interface RegistryEntry {
  coord: string
  name?: string
  description?: string
  installs?: string
}

export interface SearchRegistryOptions {
  fetch?: typeof safeFetch
  maxBytes?: number
  timeoutMs?: number
  maxCacheEntries?: number
  now?: () => number
}

interface CacheEntry {
  at: number
  value: RegistryEntry[]
}

const findCache = new Map<string, CacheEntry>()

export function clearRegistrySearchCache(): void {
  findCache.clear()
}

export function getRegistrySearchCacheSize(): number {
  return findCache.size
}

function getCached(key: string, now: number): RegistryEntry[] | undefined {
  const cached = findCache.get(key)
  if (!cached) return undefined
  if (now - cached.at >= CACHE_TTL_MS) {
    findCache.delete(key)
    return undefined
  }
  // Refresh LRU recency.
  findCache.delete(key)
  findCache.set(key, cached)
  return cached.value
}

function setCached(key: string, value: RegistryEntry[], now: number, maxEntries: number): void {
  findCache.delete(key)
  findCache.set(key, { at: now, value })
  const cap = Math.max(1, maxEntries)
  while (findCache.size > cap) {
    const oldest = findCache.keys().next().value
    if (oldest === undefined) break
    findCache.delete(oldest)
  }
}

/** Strip ANSI color codes from skills CLI output. */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

/** Parse `owner/repo@skill` or bare `owner/repo`. */
export function parseRegistryCoord(coord: string): { repo: string; skill?: string } {
  const normalized = coord.trim()
  if (!normalized) throw new Error('coord required')
  const slash = normalized.indexOf('/')
  const at = normalized.lastIndexOf('@')
  if (slash > 0 && at > slash) {
    const skill = normalized.slice(at + 1)
    if (!SKILL_NAME_RE.test(skill)) {
      throw new Error(`invalid skill name "${skill}" — use lowercase letters, digits and dashes`)
    }
    return { repo: normalized.slice(0, at), skill }
  }
  return { repo: normalized }
}

/** Parse legacy `skills find` text output (retained as a pure parser helper). */
export function parseSkillsFind(stdout: string): RegistryEntry[] {
  const entries: RegistryEntry[] = []
  const seen = new Set<string>()
  for (const line of stdout.split('\n')) {
    const clean = stripAnsi(line).trim()
    // mattpocock/skills@grill-me 451.6K installs
    const m = clean.match(/^([\w.-]+\/[\w.-]+@[\w.-]+)(?:\s+([\d.]+\s*[KMB]?\s*installs?))?/i)
    if (!m?.[1]) continue
    if (seen.has(m[1])) continue
    seen.add(m[1])
    entries.push({
      coord: m[1],
      name: m[1],
      installs: m[2]?.trim(),
    })
  }
  return entries
}

function formatInstalls(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    if (raw >= 1_000_000) return `${(raw / 1_000_000).toFixed(1).replace(/\.0$/, '')}M installs`
    if (raw >= 1_000) return `${(raw / 1_000).toFixed(1).replace(/\.0$/, '')}K installs`
    return `${Math.round(raw)} installs`
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim().slice(0, 64)
  }
  return undefined
}

function extractCoord(item: Record<string, unknown>): string | null {
  const source = typeof item.source === 'string' ? item.source.trim() : ''
  const skillId = typeof item.skillId === 'string' ? item.skillId.trim() : ''
  const name = typeof item.name === 'string' ? item.name.trim() : ''
  if (source && (skillId || name)) {
    const candidate = formatValidCoord(source, skillId || name)
    if (candidate) return candidate
  }

  const owner = typeof item.owner === 'string' ? item.owner.trim() : ''
  const repo = typeof item.repo === 'string' ? item.repo.trim() : ''
  const skill = typeof item.skill === 'string' ? item.skill.trim() : ''
  if (owner && repo && skill) {
    const candidate = formatValidCoord(`${owner}/${repo}`, skill)
    if (candidate) return candidate
  }

  if (typeof item.id === 'string') {
    const parts = item.id.trim().split('/')
    if (parts.length === 3) {
      const candidate = formatValidCoord(`${parts[0]}/${parts[1]}`, parts[2]!)
      if (candidate) return candidate
    }
  }
  return null
}

/** Parse JSON response from the skills.sh HTTPS search API. */
export function parseSkillsCatalogResponse(payload: unknown): RegistryEntry[] {
  if (!payload || typeof payload !== 'object') return []
  const rawSkills = (payload as { skills?: unknown }).skills
  if (!Array.isArray(rawSkills)) return []

  const entries: RegistryEntry[] = []
  const seen = new Set<string>()
  for (const raw of rawSkills) {
    if (entries.length >= MAX_RESULTS) break
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const coord = extractCoord(item)
    if (!coord || seen.has(coord)) continue
    seen.add(coord)
    const description =
      typeof item.description === 'string' && item.description.trim()
        ? item.description.trim().slice(0, 500)
        : undefined
    const installs = formatInstalls(item.installs)
    entries.push({
      coord,
      name: coord,
      ...(description ? { description } : {}),
      ...(installs ? { installs } : {}),
    })
  }
  return entries
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  const cl = res.headers.get('content-length')
  if (cl !== null) {
    const declared = Number(cl)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new Error('registry_unavailable: catalog response too large')
    }
  }

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new Error('registry_unavailable: catalog response too large')
    }
    return new TextDecoder().decode(buf)
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('registry_unavailable: catalog response too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

async function fetchSkillsCatalog(
  query: string,
  opts: SearchRegistryOptions = {},
): Promise<RegistryEntry[]> {
  const q = query.trim()
  if (q.length < 2) return []
  if (q.length > MAX_QUERY_LENGTH) {
    throw new Error('registry query too long')
  }

  const now = opts.now ? opts.now() : Date.now()
  const cacheKey = q.toLowerCase()
  const cached = getCached(cacheKey, now)
  if (cached) return cached

  const fetchFn = opts.fetch ?? safeFetch
  const maxBytes = opts.maxBytes ?? MAX_CATALOG_RESPONSE_BYTES
  const timeoutMs = opts.timeoutMs ?? CATALOG_TIMEOUT_MS
  const maxCacheEntries = opts.maxCacheEntries ?? MAX_CACHE_ENTRIES

  const url = new URL(SKILLS_SEARCH_URL)
  url.searchParams.set('q', q)
  url.searchParams.set('limit', '25')

  let text: string
  try {
    const res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`upstream returned HTTP ${res.status}`)
    }
    text = await readResponseTextBounded(res, maxBytes)
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('registry_unavailable:')) throw e
    const msg = e instanceof Error ? e.message : 'catalog request failed'
    throw new Error(`registry_unavailable: ${msg}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('registry_unavailable: invalid catalog JSON')
  }

  const value = parseSkillsCatalogResponse(parsed)
  setCached(cacheKey, value, now, maxCacheEntries)
  return value
}

/** Search skills.sh catalog directly over HTTPS (SSRF-guarded, byte-capped, bounded LRU cache). */
export async function searchRegistry(
  query: string,
  opts?: SearchRegistryOptions,
): Promise<RegistryEntry[]> {
  const q = query.trim()
  if (q.length < 2) return []

  const results = await fetchSkillsCatalog(q, opts)

  // Exact owner/repo typed without @skill — surface matching catalog entries
  if (results.length === 0 && isValidOwnerRepo(q)) {
    const owner = q.split('/')[0] ?? q
    if (owner.length >= 2) {
      const byRepo = await fetchSkillsCatalog(owner, opts)
      return byRepo.filter((e) => e.coord.toLowerCase().startsWith(`${q.toLowerCase()}@`))
    }
  }

  return results
}

/** Resolve owner/repo to git URL (GitHub heuristic; skills CLI echoes Source on add). */
export async function resolveRegistryGit(repo: string): Promise<{ gitUrl: string; ref: string }> {
  const normalized = repo.trim()
  if (!isValidOwnerRepo(normalized)) {
    throw new Error(`invalid registry repo "${normalized}" — expected owner/repo`)
  }
  return {
    gitUrl: `https://github.com/${normalized}.git`,
    ref: 'main',
  }
}
