import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import yauzl from 'yauzl'
import { maxSkillPackBytes, maxSkillPackFiles } from './limits.js'

const S_IFMT = 0o170000
const S_IFLNK = 0o120000
const S_IFREG = 0o100000
const S_IFDIR = 0o040000
const ZIP_HOST_UNIX = 3
const ZIP_HOST_OSX = 19

export interface ZipListingEntry {
  path: string
  size: number
  isDir: boolean
}

export interface SafeUnzipOptions {
  maxFiles?: number
  maxBytes?: number
}

/** Parse `unzip -l` including directory rows (retained as a pure parser helper). */
export function parseUnzipListRaw(out: string): ZipListingEntry[] {
  const entries: ZipListingEntry[] = []
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(?:\d{2}-\d{2}-\d{2,4}|\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}\s+(.+)$/)
    if (!m) continue
    const p = m[2]!.trim()
    if (p === '----') continue
    entries.push({
      path: p,
      size: Number(m[1]),
      isDir: p.endsWith('/'),
    })
  }
  return entries
}

export function assertSafeZipEntryPath(entryPath: string): void {
  const norm = entryPath.replace(/\\/g, '/')
  const segments = norm.split('/')
  if (
    !norm ||
    norm.startsWith('/') ||
    /^[A-Za-z]:/.test(norm) ||
    path.isAbsolute(norm) ||
    segments.includes('..') ||
    norm.includes('\0')
  ) {
    throw new Error(`unsafe zip entry path: ${entryPath}`)
  }
}

export function resolveZipOutputPath(destDir: string, entryPath: string): string {
  assertSafeZipEntryPath(entryPath)
  const norm = entryPath.replace(/\\/g, '/')
  const out = path.join(destDir, norm)
  const resolved = path.resolve(out)
  const root = path.resolve(destDir)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`zip entry escapes destination: ${entryPath}`)
  }
  return resolved
}

export function assertZipListingSafe(entries: ZipListingEntry[]): void {
  for (const e of entries) {
    resolveZipOutputPath('/tmp/skill-pack-root', e.path)
  }
}

/** Canonical case-insensitive NFC key so macOS/Windows case or Unicode collisions are caught. */
function canonicalPathKey(resolvedDest: string, targetPath: string): string {
  return canonicalNameKey(path.relative(resolvedDest, targetPath).replace(/\\/g, '/'))
}

async function ensureDirTracked(
  dirPath: string,
  resolvedDest: string,
  createdDirs: Set<string>,
): Promise<void> {
  const missing: string[] = []
  let cur = dirPath
  while (cur !== resolvedDest && cur.startsWith(resolvedDest + path.sep)) {
    try {
      await lstat(cur)
      break
    } catch {
      missing.push(cur)
      cur = path.dirname(cur)
    }
  }
  if (missing.length > 0) {
    await mkdir(dirPath, { recursive: true })
    for (const d of missing) createdDirs.add(d)
  }
}

/**
 * Pure-JS bounded streaming zip extraction via `yauzl` (Node `zlib`, zero `unzip` CLI).
 *
 * Pass 1 validates the entire central directory before writing a single byte to disk:
 * entry/file count caps, per-entry & cumulative declared size caps, path traversal,
 * absolute paths, drive letters, symlinks/special Unix file types, encryption, and
 * duplicate/conflicting paths (including case-only and NFC/NFD Unicode collisions).
 *
 * Pass 2 streams each file entry while enforcing live per-entry and cumulative
 * decompressed byte limits (stopping dishonest zip bombs before writing overflow bytes),
 * verifying full chunk writes, and opening target files with `O_NOFOLLOW`.
 */
export async function safeUnzipToDirectory(
  bytes: Buffer,
  dest: string,
  opts: SafeUnzipOptions = {},
): Promise<void> {
  const maxFiles = opts.maxFiles ?? maxSkillPackFiles()
  const maxBytes = opts.maxBytes ?? maxSkillPackBytes()
  const maxTotalEntries = maxFiles * 2 + 100
  const resolvedDest = path.resolve(dest)

  const zip = await yauzl.fromBufferPromise(bytes, {
    lazyEntries: true,
    strictFileNames: false,
    validateEntrySizes: true,
  })

  try {
    if (zip.entryCount > maxTotalEntries) {
      throw new Error(`zip contains too many entries (${zip.entryCount} > ${maxTotalEntries})`)
    }

    const filesToExtract: { entry: yauzl.Entry; outFile: string; mode: number }[] = []
    const seenFiles = new Set<string>()
    const seenDirs = new Set<string>()
    let totalEntries = 0
    let fileCount = 0
    let declaredTotalBytes = 0

    for await (const entry of zip.eachEntry()) {
      totalEntries += 1
      if (totalEntries > maxTotalEntries) {
        throw new Error(`zip contains too many entries (> ${maxTotalEntries})`)
      }

      const unixMode = entry.externalFileAttributes >>> 16
      const fileType = unixMode & S_IFMT
      if (fileType === S_IFLNK) {
        throw new Error(`symlinks are not allowed in zip: ${entry.fileName}`)
      }
      if (fileType !== 0 && fileType !== S_IFREG && fileType !== S_IFDIR) {
        throw new Error(`unsupported special file in zip: ${entry.fileName}`)
      }
      if (entry.isEncrypted()) {
        throw new Error(`encrypted zip entries are not allowed: ${entry.fileName}`)
      }

      const norm = entry.fileName.replace(/\\/g, '/')
      const isDir = norm.endsWith('/') || fileType === S_IFDIR
      const outFile = resolveZipOutputPath(resolvedDest, entry.fileName)
      const key = canonicalPathKey(resolvedDest, outFile)

      if (isDir) {
        if (key && seenFiles.has(key)) {
          throw new Error(`conflicting zip entry path: ${entry.fileName}`)
        }
        if (key) seenDirs.add(key)
        continue
      }

      if (outFile === resolvedDest || !key) {
        throw new Error(`unsafe zip entry path: ${entry.fileName}`)
      }
      if (seenFiles.has(key) || seenDirs.has(key)) {
        throw new Error(`duplicate or conflicting zip entry path: ${entry.fileName}`)
      }

      // Ensure no ancestor directory of this file was already declared as a regular file.
      let ancestor = path.dirname(outFile)
      while (ancestor !== resolvedDest && ancestor.startsWith(resolvedDest + path.sep)) {
        const ancestorKey = canonicalPathKey(resolvedDest, ancestor)
        if (seenFiles.has(ancestorKey)) {
          throw new Error(`conflicting zip entry path: ${entry.fileName}`)
        }
        seenDirs.add(ancestorKey)
        ancestor = path.dirname(ancestor)
      }
      seenFiles.add(key)

      if (!entry.canDecodeFileData()) {
        throw new Error(`unsupported zip compression method: ${entry.fileName}`)
      }

      fileCount += 1
      if (fileCount > maxFiles) {
        throw new Error(`too many files in zip (${fileCount} > ${maxFiles})`)
      }
      if (entry.uncompressedSize > maxBytes) {
        throw new Error(`zip entry too large (${entry.uncompressedSize} > ${maxBytes} bytes)`)
      }
      declaredTotalBytes += entry.uncompressedSize
      if (declaredTotalBytes > maxBytes) {
        throw new Error(`zip exceeds maximum uncompressed size (${maxBytes} bytes)`)
      }

      const hostOs = entry.versionMadeBy >> 8
      const executable = (hostOs === ZIP_HOST_UNIX || hostOs === ZIP_HOST_OSX) && (unixMode & 0o111) !== 0
      filesToExtract.push({
        entry,
        outFile,
        mode: executable ? 0o755 : 0o644,
      })
    }

    let cumulativeBytes = 0
    const writtenFiles: string[] = []
    const createdDirs = new Set<string>()
    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_TRUNC |
      (fsConstants.O_NOFOLLOW ?? 0)

    try {
      for (const { entry, outFile, mode } of filesToExtract) {
        await ensureDirTracked(path.dirname(outFile), resolvedDest, createdDirs)
        const fh = await open(outFile, openFlags, mode)
        writtenFiles.push(outFile)
        let entryBytes = 0
        try {
          const stream = await zip.openReadStreamPromise(entry)
          for await (const chunk of stream as AsyncIterable<Buffer>) {
            entryBytes += chunk.length
            cumulativeBytes += chunk.length
            if (entryBytes > maxBytes || cumulativeBytes > maxBytes) {
              stream.on('error', () => {})
              stream.destroy()
              throw new Error(`zip exceeds maximum uncompressed size (${maxBytes} bytes)`)
            }
            let offset = 0
            while (offset < chunk.length) {
              const { bytesWritten } = await fh.write(chunk, offset, chunk.length - offset)
              if (bytesWritten <= 0) {
                throw new Error('short write while extracting zip entry')
              }
              offset += bytesWritten
            }
          }
        } finally {
          await fh.close()
        }
      }
    } catch (err) {
      await Promise.all(writtenFiles.map((f) => rm(f, { force: true }).catch(() => {})))
      const dirsDeepestFirst = [...createdDirs].sort((a, b) => b.length - a.length)
      for (const d of dirsDeepestFirst) {
        await rmdir(d).catch(() => {})
      }
      throw err
    }
  } finally {
    zip.close()
  }
}

/** Key under which two names collide on a case- or normalization-insensitive filesystem. */
export function canonicalNameKey(name: string): string {
  return name.normalize('NFC').toLowerCase()
}
