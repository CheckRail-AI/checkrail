import { prisma } from '../db.js'
import { isAiError, runNouls, type NoulQuestion } from '../lib/ai/index.js'

// Task 14.9: search the org catalog (Bundles + SkillPacks). With AI Assist on, a keyword
// shortlist is reranked by TypeSafe: one Noul per candidate ("would this entry help with
// the query?"), sorted by probability. Otherwise (or on any AI failure) a plain ILIKE
// keyword match — the manual equivalent ADR-0030 requires. Nothing here sits in the
// sync/apply path.

// ponytail: the shortlist is keyword hits first, then the newest entries, capped at
// RERANK_CANDIDATES out of the AI_CANDIDATE_CAP newest per kind. An entry that shares no
// word with the query and is not recent is never reranked. Upgrade path: pgvector
// embeddings on slug/name/description for the shortlist, then the same rerank.
const AI_CANDIDATE_CAP = 300
const RERANK_CANDIDATES = 100
/** ponytail: uncalibrated cut-off, "more likely relevant than not". Tune on real queries. */
const RELEVANT = 0.5
const RERANK_VERSION = '1'
const RESULT_LIMIT = 20

export interface CatalogHit {
  kind: 'bundle' | 'skill_pack'
  id: string
  slug: string
  displayName: string
  description: string | null
}

export interface CatalogSearchResult {
  ranking: 'ai' | 'keyword'
  /** Why AI ranking was not used (ai_disabled, ai_budget_exceeded, …); null when it was. */
  degradedReason: string | null
  results: CatalogHit[]
}

type Row = Omit<CatalogHit, 'kind'>

const SELECT = { id: true, slug: true, displayName: true, description: true } as const

async function loadCandidates(organizationId: string, where: object, take?: number) {
  const [bundles, skillPacks] = await Promise.all([
    prisma.bundle.findMany({
      where: { organizationId, archivedAt: null, ...where },
      select: SELECT,
      orderBy: { createdAt: 'desc' },
      take,
    }),
    prisma.skillPack.findMany({
      where: { organizationId, archivedAt: null, ...where },
      select: SELECT,
      orderBy: { createdAt: 'desc' },
      take,
    }),
  ])
  return [
    ...bundles.map((b) => ({ ...b, kind: 'bundle' as const })),
    ...skillPacks.map((p) => ({ ...p, kind: 'skill_pack' as const })),
  ]
}

function terms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2))].slice(0, 8)
}

/** Keyword score: a hit in slug/name counts triple; ties keep the DB order. */
export function keywordScore(row: Row, words: string[]): number {
  const title = `${row.slug} ${row.displayName}`.toLowerCase()
  const description = (row.description ?? '').toLowerCase()
  return words.reduce((score, w) => score + (title.includes(w) ? 3 : 0) + (description.includes(w) ? 1 : 0), 0)
}

export async function keywordSearch(organizationId: string, query: string): Promise<CatalogHit[]> {
  const words = terms(query)
  if (words.length === 0) return []
  const rows = await loadCandidates(organizationId, {
    OR: words.flatMap((w) =>
      (['slug', 'displayName', 'description'] as const).map((field) => ({
        [field]: { contains: w, mode: 'insensitive' as const },
      })),
    ),
  })
  return rows
    .map((row) => ({ row, score: keywordScore(row, words) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, RESULT_LIMIT)
    .map(({ row }) => row)
}

function relevanceQuestion(row: Row & { kind: CatalogHit['kind'] }): NoulQuestion {
  return {
    type: 'noul',
    instructions: {
      entry: {
        kind: row.kind === 'bundle' ? 'Bundle' : 'SkillPack',
        name: row.displayName,
        slug: row.slug,
        description: row.description ?? '',
      },
      question: 'Would `entry` help with what `query` is looking for?',
    },
    criteria: {
      true: '`entry` provides the capability, tools, or workflow `query` asks for.',
      false: '`entry` is for something else, even if it shares words with `query`.',
    },
  }
}

export async function searchCatalog(
  organizationId: string,
  memberId: string,
  query: string,
): Promise<CatalogSearchResult> {
  const candidates = await loadCandidates(organizationId, {}, AI_CANDIDATE_CAP)
  if (candidates.length === 0) return { ranking: 'keyword', degradedReason: null, results: [] }

  const words = terms(query)
  const shortlist = candidates
    .map((row) => ({ row, score: keywordScore(row, words) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, RERANK_CANDIDATES)
    .map(({ row }) => row)

  try {
    const {
      nouls: [nouls],
    } = await runNouls(organizationId, memberId, {
      feature: 'catalog_search',
      questionSet: 'catalog_rerank',
      version: RERANK_VERSION,
      states: [
        {
          query,
          catalog:
            'An enterprise AI governance catalog. Bundles are approved sets of MCP servers and skills distributed to employee laptops; SkillPacks are agent skills.',
        },
      ],
      questions: Object.fromEntries(shortlist.map((row, i) => [`c${i}`, relevanceQuestion(row)])),
    })
    const results = shortlist
      .map((row, i) => ({ row, p: nouls![`c${i}`]! }))
      .filter(({ p }) => p >= RELEVANT)
      .sort((a, b) => b.p - a.p)
      .slice(0, RESULT_LIMIT)
      .map(({ row }) => row)
    return { ranking: 'ai', degradedReason: null, results }
  } catch (err) {
    if (!isAiError(err)) throw err
    return { ranking: 'keyword', degradedReason: err.code, results: await keywordSearch(organizationId, query) }
  }
}
