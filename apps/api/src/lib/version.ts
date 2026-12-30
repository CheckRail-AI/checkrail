import { readFileSync } from 'node:fs'

/** Release from the repo's version.txt (release-please bumps it; the image copies it next to apps/). */
function readVersion(): string | null {
  try {
    return readFileSync(new URL('../../../../version.txt', import.meta.url), 'utf8').trim() || null
  } catch {
    return null
  }
}

export interface ServiceVersion {
  version: string | null
  /** Short commit: builds between two releases share a version. GIT_SHA is baked into our images; Coolify sets SOURCE_COMMIT. */
  commit: string | null
}

export const apiVersion: ServiceVersion = {
  version: readVersion(),
  commit: (process.env.GIT_SHA || process.env.SOURCE_COMMIT || '').slice(0, 7) || null,
}
