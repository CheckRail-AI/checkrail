import { z } from 'zod'

const REPO = 'CheckRail-AI/checkrail'
const HOUR = 60 * 60 * 1000

export interface Release {
  version: string
  publishedAt: string
  url: string
  security: boolean
  breaking: boolean
}

const releasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    published_at: z.string().nullable(),
    body: z.string().nullish(),
    draft: z.boolean(),
    prerelease: z.boolean(),
  }),
)

const parts = (version: string) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number)

/** > 0 when a is the newer release. */
function compare(a: string, b: string): number {
  const [x, y] = [parts(a)!, parts(b)!]
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!
}

/** False when either side is not a plain x.y.z: we never call a build we cannot place outdated. */
export function isOlder(version: string, than: string | null): boolean {
  return Boolean(than && parts(version) && parts(than) && compare(version, than) < 0)
}

/** GitHub's list, reduced to what we show. The URL is ours, not the response's. */
export function parseReleases(json: unknown): Release[] {
  return releasesSchema
    .parse(json)
    .filter((r) => !r.draft && !r.prerelease && r.published_at && parts(r.tag_name))
    .map((r) => ({
      version: r.tag_name.replace(/^v/, ''),
      publishedAt: r.published_at!,
      url: `https://github.com/${REPO}/releases/tag/${r.tag_name}`,
      // release-please writes "* **security:** …" for a fix(security) commit, and a "⚠ BREAKING CHANGES" heading.
      security: /^[*-] \*\*[^*\n]*\bsecurity\b[^*\n]*:\*\*/im.test(r.body ?? ''),
      breaking: /^#+ .*BREAKING CHANGE/im.test(r.body ?? ''),
    }))
    .sort((a, b) => compare(b.version, a.version))
}

/** Newest first. A release is an hour old before we name it: its images are pushed after it is published. */
export function newerReleases(releases: Release[], current: string | null, now = Date.now()): Release[] {
  if (!current || !parts(current)) return []
  return releases.filter((r) => compare(r.version, current) > 0 && now - Date.parse(r.publishedAt) >= HOUR)
}

// ponytail: kept per process, so each API copy asks once a day and again after a restart.
// ponytail: the newest 30 releases; an install further behind misses the flags of older ones.
let cache: { releases: Release[]; checkedAt: number } | null = null
let nextTry = 0
let pending: Promise<void> | null = null

async function refresh(): Promise<void> {
  try {
    // GitHub requires a User-Agent. It names the product only: no version, organization or install id.
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'CheckRail' },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    cache = { releases: parseReleases(await res.json()), checkedAt: Date.now() }
    nextTry = Date.now() + 24 * HOUR
  } catch (error) {
    nextTry = Date.now() + HOUR
    console.warn('[updates] could not read the CheckRail releases:', error instanceof Error ? error.message : error)
  }
}

/** The last answer, renewed at most once a day and only while someone asks. null = never reached GitHub. */
export async function knownReleases(): Promise<typeof cache> {
  if (Date.now() >= nextTry) {
    pending ??= refresh().finally(() => {
      pending = null
    })
    await pending
  }
  return cache
}

export function resetUpdatesForTests(): void {
  cache = null
  nextTry = 0
}
