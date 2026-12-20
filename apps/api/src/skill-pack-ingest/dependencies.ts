import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SKILL_MD } from './limits.js'
import { parseSkillMeta, SKILL_NAME_RE } from './skill-meta.js'

/** Untrusted clone: never load a SKILL.md beyond this many bytes into memory. */
const SKILL_MD_READ_CAP = 256 * 1024
/** Untrusted clone: stop walking after this many directories. */
const MAX_DIRS_VISITED = 5_000

async function readCapped(path: string): Promise<string> {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(SKILL_MD_READ_CAP)
    const { bytesRead } = await fh.read(buf, 0, SKILL_MD_READ_CAP, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

export interface RepoSkill {
  /** frontmatter name, else folder name */
  name: string
  dir: string
  description?: string
  mentions: string[]
}

const SKIP_DIRS = new Set(['.git', 'node_modules'])

/**
 * Every folder in the clone holding a SKILL.md, indexed by skill name and folder name.
 * Deterministic: entries are walked in sorted order, the first hit wins per name (upstream
 * repos keep deprecated copies under other folders), and a frontmatter `name` match always
 * beats a folder-name alias. Symlinks are skipped (lstat).
 */
export async function listRepoSkills(cloneDir: string): Promise<Map<string, RepoSkill>> {
  const byFrontmatter = new Map<string, RepoSkill>()
  const byFolder = new Map<string, RepoSkill>()
  let visited = 0
  async function walk(dir: string): Promise<void> {
    if (++visited > MAX_DIRS_VISITED) return
    for (const entry of (await readdir(dir)).sort()) {
      if (SKIP_DIRS.has(entry)) continue
      const full = join(dir, entry)
      const st = await lstat(full)
      if (!st.isDirectory()) continue
      try {
        const mdStat = await lstat(join(full, SKILL_MD))
        if (mdStat.isFile()) {
          const meta = parseSkillMeta(await readCapped(join(full, SKILL_MD)), entry)
          const skill: RepoSkill = { name: meta.skillName, dir: full, description: meta.description, mentions: meta.mentions }
          if (!byFrontmatter.has(meta.skillName)) byFrontmatter.set(meta.skillName, skill)
          if (SKILL_NAME_RE.test(entry) && !byFolder.has(entry)) byFolder.set(entry, skill)
        }
      } catch {
        /* not a skill folder */
      }
      await walk(full)
    }
  }
  await walk(cloneDir)
  const merged = new Map<string, RepoSkill>(byFolder)
  for (const [name, skill] of byFrontmatter) merged.set(name, skill)
  return merged
}

export interface ClosurePlan {
  /** Skill names to import, in dependency-first order (deps before dependents). */
  toImport: string[]
  /** Mentioned names found neither in the repo nor the catalog. */
  unresolved: string[]
}

/**
 * Pure BFS over mentions. `available` = names the catalog already provides (never
 * re-imported); `repo` = names importable from the clone. Cycles are fine: visited set.
 */
export function planDependencyClosure(
  roots: string[],
  repo: Pick<Map<string, { mentions: string[] }>, 'get'>,
  available: Set<string>,
): ClosurePlan {
  const toImport: string[] = []
  const unresolved: string[] = []
  const seen = new Set<string>()
  const visit = (name: string) => {
    if (seen.has(name)) return
    seen.add(name)
    if (available.has(name)) return
    const skill = repo.get(name)
    if (!skill) {
      unresolved.push(name)
      return
    }
    for (const dep of skill.mentions) visit(dep)
    toImport.push(name)
  }
  for (const r of roots) visit(r)
  return { toImport, unresolved }
}
