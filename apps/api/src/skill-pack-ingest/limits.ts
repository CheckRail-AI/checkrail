export function maxSkillPackFiles(): number {
  const n = Number(process.env.SKILL_PACK_MAX_FILES ?? 500)
  return Number.isFinite(n) && n > 0 ? n : 500
}

export function maxSkillPackBytes(): number {
  const n = Number(process.env.SKILL_PACK_MAX_BYTES ?? 50 * 1024 * 1024)
  return Number.isFinite(n) && n > 0 ? n : 50 * 1024 * 1024
}

export const SKILL_MD = 'SKILL.md'
export const PREVIEW_MAX_BYTES = 8192
