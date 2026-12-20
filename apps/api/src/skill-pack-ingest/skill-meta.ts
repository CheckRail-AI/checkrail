import { parse as parseYaml } from 'yaml'

/** Skill names as harnesses accept them (same shape as catalog slugs). */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/

export interface SkillMeta {
  /** frontmatter `name`, else the caller-supplied fallback (source folder / slug) */
  skillName: string
  description?: string
  /** Skill names this SKILL.md tells the agent to invoke (pattern hits, unresolved). */
  mentions: string[]
}

export function parseFrontmatter(text: string): Record<string, unknown> {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!m) return {}
  try {
    const parsed = parseYaml(m[1]!)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * The Agent Skills format has no dependency field; skills invoke each other in prose.
 * Two high-precision patterns (ADR-0016):
 *   1. `Skill tool with "grilling"` / 'grilling' / `grilling` — also `twice, for "a" and "b"`
 *   2. inline code `/grilling` — the classic slash-command mention
 * Bare `/path` tokens are NOT matched: `/assets`, `/settings` are paths, not skills.
 */
export function detectSkillMentions(body: string, self?: string): string[] {
  const found = new Set<string>()
  const add = (raw: string | undefined) => {
    const name = raw?.trim().replace(/^\//, '').toLowerCase()
    if (name && name !== self && SKILL_NAME_RE.test(name)) found.add(name)
  }
  // 1. "Skill tool with" — capture every quoted token up to the end of the sentence.
  for (const m of body.matchAll(/skill tool(?:[\s,]+\w+){0,3}?[\s,]+(?:with|for)\b([^.\n]*)/gi)) {
    for (const q of m[1]!.matchAll(/["'`]\/?([a-z0-9][a-z0-9-]*)["'`]/gi)) add(q[1])
  }
  // 2. `/name` in inline code.
  for (const m of body.matchAll(/`\/([a-z0-9][a-z0-9-]*)`/gi)) add(m[1])
  return [...found].sort()
}

export function parseSkillMeta(skillMd: string, fallbackName: string): SkillMeta {
  const fm = parseFrontmatter(skillMd)
  const rawName = typeof fm.name === 'string' ? fm.name.trim().toLowerCase() : ''
  const skillName = SKILL_NAME_RE.test(rawName) ? rawName : fallbackName
  const description = typeof fm.description === 'string' ? fm.description.trim() : undefined
  return { skillName, description, mentions: detectSkillMentions(skillMd, skillName) }
}

/**
 * Split mentions into stored dependencies (resolvable to a known skill) and warnings.
 * `known` = skill names/slugs available in the import source or the org catalog.
 * Unknown mentions are never stored, so a false positive cannot block a Bundle.
 */
export function resolveDependencies(
  mentions: string[],
  known: Iterable<string>,
): { dependencies: string[]; unresolved: string[] } {
  const set = new Set(known)
  const dependencies: string[] = []
  const unresolved: string[] = []
  for (const name of mentions) (set.has(name) ? dependencies : unresolved).push(name)
  return { dependencies, unresolved }
}

export function skillMetaWarnings(
  meta: Pick<SkillMeta, 'skillName'>,
  slug: string,
  unresolved: string[],
): string[] {
  const warnings: string[] = []
  if (meta.skillName !== slug) {
    warnings.push(
      `SKILL.md name "${meta.skillName}" differs from pack slug "${slug}" — skills install under the slug directory, so other skills invoking "${meta.skillName}" will not find it`,
    )
  }
  for (const name of unresolved) {
    warnings.push(`invokes skill "${name}" which is not in the import source or this catalog`)
  }
  return warnings
}
