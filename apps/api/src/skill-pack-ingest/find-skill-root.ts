import { access, lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SKILL_MD } from './limits.js'

/** Walk clone tree for a directory named skillName containing SKILL.md. */
export async function findSkillPackRoot(cloneDir: string, skillName: string): Promise<string> {
  async function walk(dir: string): Promise<string | null> {
    for (const name of await readdir(dir)) {
      const full = join(dir, name)
      const st = await lstat(full)
      if (!st.isDirectory()) continue
      if (name === skillName) {
        try {
          await access(join(full, SKILL_MD))
          return full
        } catch {
          /* keep searching siblings */
        }
      }
      const nested = await walk(full)
      if (nested) return nested
    }
    return null
  }
  const found = await walk(cloneDir)
  if (!found) {
    throw new Error(
      `skill "${skillName}" not found in repository (expected a folder named ${skillName} with ${SKILL_MD})`,
    )
  }
  return found
}
