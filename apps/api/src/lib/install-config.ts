import { constants } from 'node:fs'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isMap, parseDocument } from 'yaml'
import { blobRoot } from './blob-store.js'

/**
 * Settings of a self-hosted install, not of an Organization: `config.yaml` next to the local
 * blobs, the one folder our images already keep across updates. Read on every use, so an
 * operator's edit counts at once.
 */
export interface InstallConfig {
  updateCheck: boolean
  /** Why the console cannot change the file. An unreadable file also keeps the check off. */
  locked: 'read_only' | 'invalid' | null
}

const HEADER = ' Settings of this CheckRail install. Settings > General in the console changes this file.'

const configFile = () => path.join(blobRoot(), 'config.yaml')
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** null = the file is there but is not a config we understand. */
async function load() {
  const text = await readFile(configFile(), 'utf8').catch((error) => {
    if (missing(error)) return ''
    throw error
  })
  const doc = parseDocument(text)
  if (doc.errors.length) return null
  const value: unknown = doc.toJS()
  if (value !== null && (typeof value !== 'object' || Array.isArray(value))) return null
  const updateCheck = (value as { updateCheck?: unknown } | null)?.updateCheck ?? true
  return typeof updateCheck === 'boolean' ? { doc, updateCheck } : null
}

async function writable(): Promise<boolean> {
  for (const target of [configFile(), blobRoot()]) {
    try {
      await access(target, constants.W_OK)
      return true
    } catch (error) {
      if (!missing(error)) return false
    }
  }
  return true // Neither exists yet; the first save creates both.
}

export async function readInstallConfig(): Promise<InstallConfig> {
  // Someone who wrote `updateCheck: off` or cannot be read may have meant "no": never call out on a guess.
  const config = await load().catch(() => null)
  if (!config) return { updateCheck: false, locked: 'invalid' }
  return { updateCheck: config.updateCheck, locked: (await writable()) ? null : 'read_only' }
}

/** Keeps the operator's comments and other keys. Throws when the file cannot be changed. */
// ponytail: written in place, not renamed into place, so a config.yaml mounted as a single file works too.
export async function saveUpdateCheck(enabled: boolean): Promise<void> {
  const config = await load()
  if (!config) throw new Error('config.yaml is not valid')
  if (!isMap(config.doc.contents)) config.doc.contents = null // `null` and `~` also mean "no settings yet".
  if (config.doc.contents === null && !config.doc.commentBefore) config.doc.commentBefore = HEADER
  config.doc.set('updateCheck', enabled)
  await mkdir(blobRoot(), { recursive: true })
  await writeFile(configFile(), config.doc.toString())
}
