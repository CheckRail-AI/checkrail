/** Catalog slug: lowercase letters, digits, dashes; must start with alnum. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/

export function suggestSlug(input: string): string {
  const base = input
    .trim()
    .toLowerCase()
    .replace(/[/\\@]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (!base) return ''
  const normalized = /^[a-z0-9]/.test(base) ? base : `pack-${base}`
  return normalized.slice(0, 64)
}

export function validateSlug(slug: string): string | null {
  if (!slug) return 'Slug is required'
  if (!SLUG_PATTERN.test(slug)) {
    return 'Use lowercase letters, numbers, and dashes only (e.g. mattpocock-skills). Registry coords like owner/repo are not valid slugs.'
  }
  return null
}
