import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import yauzl from 'yauzl'
import { validateSkillPackTree, type TreeEntry } from './validate-tree.js'
import { safeUnzipToDirectory } from './zip-safe.js'

const execFileAsync = promisify(execFile)
const ZIP_TIMEOUT_MS = 30_000

export interface PackArchive {
  bytes: Buffer
  contentHash: string
  fileCount: number
  byteSize: number
  entries: TreeEntry[]
  hasScriptsExecutable: boolean
  /** Root SKILL.md text (capped) — source for skillName + dependency detection (task 19). */
  skillMd: string
}

const SKILL_MD_READ_CAP = 256 * 1024

export async function zipDirectory(src: string): Promise<Buffer> {
  const tmp = await mkdtemp(join(tmpdir(), 'skill-pack-zip-'))
  const zipPath = join(tmp, 'pack.zip')
  try {
    try {
      await execFileAsync(
        'zip',
        ['-r', '-q', zipPath, '.', '-x', '.git', '.git/*', '*/.git', '*/.git/*'],
        {
          cwd: src,
          timeout: ZIP_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          env: {
            PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
            LC_ALL: 'C',
          },
        },
      )
    } catch (e) {
      console.error(
        '[skill-pack-archive] zip creation failed:',
        e instanceof Error ? e.message.slice(0, 300) : 'unknown error',
      )
      throw new Error('failed to build skill pack archive')
    }
    return await readFile(zipPath)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

/** List zip entries without full extract (for tree endpoint), pure-JS via yauzl. */
export async function listZipEntries(bytes: Buffer): Promise<{ path: string; size: number }[]> {
  const files = await listZipFileInfo(bytes)
  return files.map(({ path, size }) => ({ path, size }))
}

/** Parse `unzip -l` stdout (retained as a pure parser helper). */
export function parseUnzipListOutput(out: string): { path: string; size: number }[] {
  const entries: { path: string; size: number }[] = []
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(?:\d{2}-\d{2}-\d{2,4}|\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}\s+(.+)$/)
    if (!m) continue
    const p = m[2]!.trim()
    if (p.endsWith('/') || p.includes('..') || p === '----') continue
    entries.push({ path: p, size: Number(m[1]) })
  }
  return entries
}

export interface ZipFileInfo {
  path: string
  size: number
  /** CRC-32 from the zip central directory (hex) — detects same-size edits. */
  crc32: string
  executable: boolean
}

/** Unix / macOS "made by" host ids in the zip versionMadeBy high byte. */
const ZIP_HOST_UNIX = 3
const ZIP_HOST_OSX = 19

const UTF8_NAME_FLAG = 0x800

/**
 * `zip` stores a UTF-8 name as it is without setting the flag that says so, and yauzl then reads it as
 * cp437 (`é` → `├⌐`). A name that is not valid UTF-8 stays as yauzl read it.
 */
function utf8NameOf(entry: yauzl.Entry): string {
  if (entry.generalPurposeBitFlag & UTF8_NAME_FLAG) return entry.fileName
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(entry.fileNameRaw)
  } catch {
    return entry.fileName
  }
}

/**
 * Pure-JS reads for the review risk report. Entry names are used literally —
 * no `unzip` CLI, so no locale/date-format output parsing and no wildcard
 * matching on attacker-controlled names.
 */
async function withZipEntries(
  bytes: Buffer,
  onEntry: (zip: yauzl.ZipFile, entry: yauzl.Entry) => Promise<void> | void,
): Promise<void> {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: false })
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith('/')) continue
      entry.fileName = utf8NameOf(entry)
      await onEntry(zip, entry)
    }
  } finally {
    zip.close()
  }
}

function isUnsafeEntryName(name: string): boolean {
  const norm = name.replace(/\\/g, '/')
  return (
    !norm ||
    norm.startsWith('/') ||
    /^[A-Za-z]:/.test(norm) ||
    norm.split('/').includes('..') ||
    norm.includes('\0')
  )
}

/** File entries with size, CRC and executable bit, sorted by path (deterministic). */
export async function listZipFileInfo(bytes: Buffer): Promise<ZipFileInfo[]> {
  const files: ZipFileInfo[] = []
  await withZipEntries(bytes, (_zip, entry) => {
    if (isUnsafeEntryName(entry.fileName)) return
    const hostOs = entry.versionMadeBy >> 8
    const mode =
      hostOs === ZIP_HOST_UNIX || hostOs === ZIP_HOST_OSX ? entry.externalFileAttributes >>> 16 : 0
    files.push({
      path: entry.fileName,
      size: entry.uncompressedSize,
      crc32: (entry.crc32 >>> 0).toString(16).padStart(8, '0'),
      executable: (mode & 0o111) !== 0,
    })
  })
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** Read selected entries (exact names) as UTF-8, each truncated to maxBytes. Missing paths are skipped. */
export async function readZipTextEntries(
  bytes: Buffer,
  paths: string[],
  maxBytes: number,
): Promise<Map<string, string>> {
  const texts = new Map<string, string>()
  if (paths.length === 0) return texts
  const wanted = new Set(paths)
  await withZipEntries(bytes, async (zip, entry) => {
    if (!wanted.has(entry.fileName) || entry.isEncrypted() || !entry.canDecodeFileData()) return
    const stream = await zip.openReadStreamPromise(entry)
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk)
      total += chunk.length
      // Leaving the loop early destroys the stream.
      if (total >= maxBytes) break
    }
    texts.set(entry.fileName, Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8'))
  })
  return texts
}

/** Whole files by path, unpacked bytes: every entry, or only `path`. The caller bounds the total size. */
export async function readZipFiles(bytes: Buffer, path?: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>()
  await withZipEntries(bytes, async (zip, entry) => {
    if (isUnsafeEntryName(entry.fileName) || (path !== undefined && entry.fileName !== path)) return
    const chunks: Buffer[] = []
    for await (const chunk of (await zip.openReadStreamPromise(entry)) as AsyncIterable<Buffer>) chunks.push(chunk)
    files.set(entry.fileName, Buffer.concat(chunks))
  })
  return files
}

export async function buildPackArchiveFromDir(srcDir: string): Promise<PackArchive> {
  const validation = await validateSkillPackTree(srcDir)
  if (!validation.ok) throw new Error(validation.error)
  const bytes = await zipDirectory(srcDir)
  const hash = createHash('sha256').update(bytes).digest('hex')
  const skillMd = (await readFile(join(srcDir, 'SKILL.md'))).subarray(0, SKILL_MD_READ_CAP).toString('utf8')
  return {
    bytes,
    contentHash: `sha256:${hash}`,
    fileCount: validation.fileCount,
    byteSize: bytes.length,
    entries: validation.entries,
    hasScriptsExecutable: validation.hasScriptsExecutable,
    skillMd,
  }
}

export async function buildPackArchiveFromZipBytes(uploadBytes: Buffer): Promise<PackArchive> {
  const tmp = await mkdtemp(join(tmpdir(), 'skill-pack-ingest-'))
  try {
    await safeUnzipToDirectory(uploadBytes, tmp)
    return await buildPackArchiveFromDir(tmp)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

export function diffTrees(
  prev: { path: string; size: number }[],
  next: { path: string; size: number }[],
): { added: string[]; removed: string[]; changed: string[] } {
  const prevMap = new Map(prev.map((e) => [e.path, e.size]))
  const nextMap = new Map(next.map((e) => [e.path, e.size]))
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  for (const [p, size] of nextMap) {
    if (!prevMap.has(p)) added.push(p)
    else if (prevMap.get(p) !== size) changed.push(p)
  }
  for (const p of prevMap.keys()) {
    if (!nextMap.has(p)) removed.push(p)
  }
  return { added, removed, changed }
}
