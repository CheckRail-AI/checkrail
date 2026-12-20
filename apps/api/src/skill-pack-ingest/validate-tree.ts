import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { maxSkillPackBytes, maxSkillPackFiles, SKILL_MD } from './limits.js'
import { canonicalNameKey } from './zip-safe.js'

export interface TreeEntry {
  path: string
  size: number
  executable: boolean
}

export type ValidationResult =
  | {
      ok: true
      entries: TreeEntry[]
      fileCount: number
      totalBytes: number
      hasScriptsExecutable: boolean
    }
  | {
      ok: false
      error: string
    }

async function walkDir(root: string, rel = ''): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = []
  const dir = rel ? path.join(root, rel) : root
  // Same rule as zip uploads (zip-safe.ts): names that differ only by case or Unicode
  // normalization collide on macOS/Windows checkouts, so a sibling pair like that is refused.
  const seen = new Set<string>()
  for (const name of await readdir(dir)) {
    const relPath = rel ? `${rel}/${name}` : name
    const key = canonicalNameKey(name)
    if (seen.has(key)) throw new Error(`duplicate or conflicting path: ${relPath}`)
    seen.add(key)
    if (relPath.includes('..') || path.isAbsolute(relPath)) {
      throw new Error('path traversal in tree')
    }
    const full = path.join(root, relPath)
    const st = await lstat(full)
    if (st.isSymbolicLink()) {
      throw new Error(`symlinks not allowed: ${relPath}`)
    }
    if (st.isDirectory()) {
      entries.push(...(await walkDir(root, relPath)))
    } else if (st.isFile()) {
      const mode = st.mode & 0o111
      entries.push({
        path: relPath.replace(/\\/g, '/'),
        size: st.size,
        executable: mode !== 0,
      })
    }
  }
  return entries
}

export async function validateSkillPackTree(rootDir: string): Promise<ValidationResult> {
  let entries: TreeEntry[]
  try {
    entries = await walkDir(rootDir)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'invalid tree' }
  }

  const hasSkillMd = entries.some((e) => e.path === SKILL_MD)
  if (!hasSkillMd) {
    return { ok: false, error: `missing ${SKILL_MD} at pack root` }
  }

  const fileCount = entries.length
  const totalBytes = entries.reduce((n, e) => n + e.size, 0)
  if (fileCount > maxSkillPackFiles()) {
    return { ok: false, error: `too many files (${fileCount} > ${maxSkillPackFiles()})` }
  }
  if (totalBytes > maxSkillPackBytes()) {
    return { ok: false, error: `pack too large (${totalBytes} > ${maxSkillPackBytes()} bytes)` }
  }

  const hasScriptsExecutable = entries.some(
    (e) => e.executable && e.path.startsWith('scripts/'),
  )

  return {
    ok: true,
    entries,
    fileCount,
    totalBytes,
    hasScriptsExecutable,
  }
}
