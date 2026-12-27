import { createHash } from 'node:crypto'
import { SKILL_LIMITS, SkillCatalogError, skillEntry, type Skill } from '@modelcontextprotocol/server/ext/skills'
import { prisma } from '../db.js'
import { Prisma } from '../generated/client.js'
import { readBlob } from '../lib/blob-store.js'
import { listZipFileInfo, parseFrontmatter, readZipFiles, SKILL_MD } from '../skill-pack-ingest/index.js'

/**
 * What Skills over MCP serves for a published SkillPackVersion (ADR-0032): the MCP skill entry, or
 * why there is none. The slug never changes, so the entry can hold its full `skill://` addresses.
 */
export type SkillManifest = { skill: Skill } | { unavailable: string }

/** Every skill lives at `skill://packs/{slug}/{name}/`; the version stays out of the address. */
const skillPath = (slug: string, name: string) => `packs/${slug}/${name}`

/** Postgres jsonb refuses NUL and lone surrogates, which a quoted YAML escape can produce. An escaped backslash before `u` is ordinary text. */
const UNSTORABLE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i
const storable = (manifest: SkillManifest): SkillManifest =>
  UNSTORABLE.test(JSON.stringify(manifest)) ? { unavailable: 'SKILL.md frontmatter has characters that cannot be stored.' } : manifest

/** Digest every file of an archive, or say why the pack cannot be served. Throws only when the archive is unreadable. */
export async function buildSkillManifest(archive: Buffer, slug: string): Promise<SkillManifest> {
  const listed = await listZipFileInfo(archive)
  const size = listed.reduce((sum, file) => sum + file.size, 0)
  if (listed.length > SKILL_LIMITS.files) {
    return { unavailable: `It has ${listed.length} files. MCP allows at most ${SKILL_LIMITS.files}.` }
  }
  if (size > SKILL_LIMITS.bytes) {
    return { unavailable: `It unpacks to ${(size / 1024 / 1024).toFixed(1)} MB. MCP allows at most ${SKILL_LIMITS.bytes / 1024 / 1024} MB.` }
  }
  const files = await readZipFiles(archive)
  // The raw name, not skillName: that one is lowercased and falls back to the folder name.
  const { name } = parseFrontmatter(files.get(SKILL_MD)?.toString('utf8') ?? '')
  try {
    const skill = await skillEntry(skillPath(slug, typeof name === 'string' && name ? name : 'unnamed'), Object.fromEntries(files))
    return storable({ skill })
  } catch (error) {
    const reasons = SkillCatalogError.isInstance(error) ? error.problems.map((p) => p.message) : [error instanceof Error ? error.message : 'unreadable skill']
    // A reason can quote the frontmatter, so it needs the same check.
    return storable({ unavailable: `${reasons.join('; ').replace(/\.$/, '')}.` })
  }
}

/** The manifest to store, or undefined (left null, computed later) when storage fails: it never blocks a publish. */
export async function skillManifestFor(version: { id: string; blobKey: string; skillPack: { slug: string } }): Promise<Prisma.InputJsonValue | undefined> {
  try {
    return (await buildSkillManifest(await readBlob(version.blobKey), version.skillPack.slug)) as unknown as Prisma.InputJsonValue
  } catch (error) {
    console.error(`[skill-manifest] ${version.id} failed:`, error instanceof Error ? error.message : error)
    return undefined
  }
}

const backfills = new Map<string, Promise<number>>()

/** Manifests for versions published before ADR-0032, or whose computation failed. Safe to run again: a call while one runs joins it. */
export function backfillSkillManifests(organizationId: string): Promise<number> {
  const running = backfills.get(organizationId)
  if (running) return running
  const run = runBackfill(organizationId).finally(() => backfills.delete(organizationId))
  backfills.set(organizationId, run)
  return run
}

async function runBackfill(organizationId: string): Promise<number> {
  const missing = await prisma.skillPackVersion.findMany({
    where: { skillPack: { organizationId }, status: 'published', skillManifest: { equals: Prisma.DbNull } },
    select: { id: true, blobKey: true, skillPack: { select: { slug: true } } },
  })
  let stored = 0
  // One at a time: each archive is held in memory.
  for (const version of missing) {
    const skillManifest = await skillManifestFor(version)
    if (!skillManifest) continue
    await prisma.skillPackVersion.update({ where: { id: version.id }, data: { skillManifest } })
    stored++
  }
  return stored
}

export function readSkillManifest(value: unknown): SkillManifest | null {
  return value && typeof value === 'object' && ('skill' in value || 'unavailable' in value) ? (value as SkillManifest) : null
}

/** Why a published version cannot be served over MCP, computing its manifest first if it has none; null when it can be. */
export async function skillUnavailableReason(version: { id: string; status: string; blobKey: string; skillPack: { slug: string } }): Promise<string | null> {
  if (version.status !== 'published') return null
  const stored = await prisma.skillPackVersion.findUnique({ where: { id: version.id }, select: { skillManifest: true } })
  let manifest = readSkillManifest(stored?.skillManifest)
  if (!manifest) {
    const skillManifest = await skillManifestFor(version)
    if (!skillManifest) return 'Its files could not be read. Open this page again to retry.'
    await prisma.skillPackVersion.update({ where: { id: version.id }, data: { skillManifest } })
    manifest = readSkillManifest(skillManifest)
  }
  return manifest && 'unavailable' in manifest ? manifest.unavailable : null
}

/** A served file's path inside its pack, from its `skill://` address. */
export function skillFilePath(skill: Skill, uri: string): string {
  return uri.slice(skill.uri.length - SKILL_MD.length).split('/').map(decodeURIComponent).join('/')
}

export type SkillFileRead = { kind: 'ok'; bytes: Buffer } | { kind: 'not_found' } | { kind: 'digest_mismatch' }

/** One file of a published version, by exact path in its stored list. The bytes must match the published digest. */
export async function readSkillFile(version: { blobKey: string; skillManifest: unknown }, path: string): Promise<SkillFileRead> {
  const manifest = readSkillManifest(version.skillManifest)
  if (!manifest || !('skill' in manifest) || manifest.skill.resources === 'dynamic') return { kind: 'not_found' }
  const { skill } = manifest
  const entry = manifest.skill.resources.find((r) => skillFilePath(skill, r.uri) === path)
  if (!entry) return { kind: 'not_found' }
  const bytes = (await readZipFiles(await readBlob(version.blobKey), path)).get(path)
  if (!bytes || `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== entry.digest) return { kind: 'digest_mismatch' }
  return { kind: 'ok', bytes }
}
