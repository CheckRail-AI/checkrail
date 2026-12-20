import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  diffTrees,
  listZipEntries,
  parseUnzipListOutput,
  zipDirectory,
} from '../src/skill-pack-ingest/archive.js'
import {
  buildGitChildEnv,
  buildGitCloneConfigArgs,
  GitCloneError,
  GitConcurrencyLimitError,
  remainingStepTimeoutMs,
  runGit,
  startPinnedConnectProxy,
  translateGitError,
  withGitClone,
  withGitCloneSlot,
} from '../src/skill-pack-ingest/git-clone.js'
import {
  assertAllowedGitRepoUrl,
  assertSafeGitRef,
  GitUrlError,
} from '../src/skill-pack-ingest/git-url.js'
import { validateSkillPackTree } from '../src/skill-pack-ingest/validate-tree.js'
import {
  assertSafeZipEntryPath,
  assertZipListingSafe,
  safeUnzipToDirectory,
} from '../src/skill-pack-ingest/zip-safe.js'

interface SyntheticZipEntry {
  name: string
  data: Buffer
  compress?: boolean
  /** Override declared uncompressed size in headers (for dishonest zip bomb tests). */
  declaredUncompressedSize?: number
  /** Unix st_mode placed in high 16 bits of externalFileAttributes (e.g. 0o120777 for symlink). */
  unixMode?: number
  /** High byte of versionMadeBy (3 = Unix, 19 = OSX, 0 = MS-DOS). Defaults to 3. */
  hostOs?: number
  /** General purpose bit flag (bit 0 = encrypted). */
  flags?: number
}

/** Minimal spec-compliant ZIP builder for security regression tests (no external deps). */
function buildZip(entries: SyntheticZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const raw = e.data
    const method = e.compress ? 8 : 0
    const payload = e.compress ? deflateRawSync(raw) : raw
    const checksum = crc32(raw) >>> 0
    const declaredSize = e.declaredUncompressedSize ?? raw.length
    const flags = (e.flags ?? 0) | 0x0800 // bit 11: UTF-8 filename encoding
    const extAttr = e.unixMode !== undefined ? (e.unixMode << 16) >>> 0 : (0o100644 << 16) >>> 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10) // mod time
    local.writeUInt16LE(0, 12) // mod date
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(declaredSize, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // extra len

    localParts.push(local, nameBuf, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(((e.hostOs ?? 3) << 8) | 20, 4) // made by host OS
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(declaredSize, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra len
    central.writeUInt16LE(0, 32) // comment len
    central.writeUInt16LE(0, 34) // disk number
    central.writeUInt16LE(0, 36) // internal attr
    central.writeUInt32LE(extAttr, 38)
    central.writeUInt32LE(offset, 42)

    centralParts.push(central, nameBuf)
    offset += local.length + nameBuf.length + payload.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

describe('skill pack ingest validation', () => {
  it('requires SKILL.md at root', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-val-'))
    try {
      await writeFile(join(dir, 'readme.txt'), 'nope')
      const r = await validateSkillPackTree(dir)
      assert.equal(r.ok, false)
      if (!r.ok) assert.match(r.error, /SKILL.md/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('accepts valid tree with SKILL.md', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-val-'))
    try {
      await writeFile(join(dir, 'SKILL.md'), '# skill')
      await writeFile(join(dir, 'extra.md'), 'x')
      const r = await validateSkillPackTree(dir)
      assert.equal(r.ok, true)
      if (r.ok) assert.equal(r.fileCount, 2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects case-only and NFC/NFD Unicode-normalization duplicate paths in a cloned tree', async (t) => {
    for (const [a, b] of [
      ['README.md', 'readme.md'],
      ['caf\u00e9.md', 'cafe\u0301.md'],
      ['Docs', 'docs'],
    ]) {
      const dir = await mkdtemp(join(tmpdir(), 'sp-val-'))
      try {
        await writeFile(join(dir, 'SKILL.md'), '# skill')
        await mkdir(join(dir, 'nested'))
        await writeFile(join(dir, 'nested', a!), 'a')
        try {
          if (b === 'docs') await mkdir(join(dir, 'nested', b))
          else await writeFile(join(dir, 'nested', b!), 'b')
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        }
        // Case- or normalization-insensitive filesystems (APFS, NTFS) fold the pair into one entry.
        if ((await readdir(join(dir, 'nested'))).length < 2) {
          t.diagnostic(`${a} vs ${b}: filesystem folds these names; case not exercised here`)
          continue
        }
        const r = await validateSkillPackTree(dir)
        assert.equal(r.ok, false, `${a} vs ${b}`)
        if (!r.ok) assert.match(r.error, /duplicate or conflicting path/)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('parseUnzipListOutput handles macOS 4-digit year', () => {
    const sample = `Archive:  pack.zip
  Length      Date    Time    Name
---------  ---------- -----   ----
      147  07-04-2026 18:05   SKILL.md
     2048  07-04-2026 18:05   templates/foo.md
---------                     -------
     2195                     2 files`
    const entries = parseUnzipListOutput(sample)
    assert.equal(entries.length, 2)
    assert.equal(entries[0]!.path, 'SKILL.md')
    assert.equal(entries[0]!.size, 147)
  })

  it('diffTrees detects added and removed paths', () => {
    const d = diffTrees(
      [{ path: 'a.md', size: 1 }],
      [{ path: 'a.md', size: 2 }, { path: 'b.md', size: 3 }],
    )
    assert.deepEqual(d.added, ['b.md'])
    assert.deepEqual(d.removed, [])
    assert.deepEqual(d.changed, ['a.md'])
  })

  it('zipDirectory excludes .git directories when archiving', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-zip-git-'))
    try {
      await mkdir(join(dir, '.git/objects'), { recursive: true })
      await mkdir(join(dir, 'nested/.git'), { recursive: true })
      await writeFile(join(dir, '.git/HEAD'), 'ref: refs/heads/main\n')
      await writeFile(join(dir, '.git/objects/secret'), 'nope')
      await writeFile(join(dir, 'nested/.git/config'), 'secret')
      await writeFile(join(dir, 'SKILL.md'), '# hello\n')
      const zipBytes = await zipDirectory(dir)
      const listed = await listZipEntries(zipBytes)
      assert.deepEqual(listed.map((e) => e.path), ['SKILL.md'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('zip-safe', () => {
  it('rejects path traversal in zip listing', () => {
    assert.throws(
      () => assertZipListingSafe([{ path: '../../../etc/passwd', size: 1, isDir: false }]),
      /unsafe zip entry path/,
    )
  })

  it('rejects absolute, backslash-traversal, drive-letter, and NUL zip entry paths', () => {
    for (const bad of [
      '/etc/passwd',
      'a\\..\\..\\etc\\passwd',
      'C:\\Windows\\System32\\cmd.exe',
      'foo\0bar.md',
    ]) {
      assert.throws(() => assertSafeZipEntryPath(bad), /unsafe zip entry path/)
    }
  })

  it('rejects zip bomb exceeding maxBytes before writing to disk', async () => {
    const bomb = buildZip([
      { name: 'SKILL.md', data: Buffer.from('# ok\n'), compress: true },
      { name: 'bomb.bin', data: Buffer.alloc(2 * 1024 * 1024, 0), compress: true },
    ])
    // Compressed bomb is only a few KiB, uncompressed is 2 MiB.
    assert.ok(bomb.length < 16 * 1024)

    const dest = await mkdtemp(join(tmpdir(), 'sp-bomb-'))
    try {
      await assert.rejects(
        () => safeUnzipToDirectory(bomb, dest, { maxFiles: 10, maxBytes: 64 * 1024 }),
        /too large|exceeds maximum uncompressed size/,
      )
      assert.deepEqual(await readdir(dest), [])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('rejects dishonest zip bomb in nested dir and cleans up both files and subdirectories', async () => {
    const bomb = buildZip([
      {
        name: 'nested/deep/lied.bin',
        data: Buffer.alloc(256 * 1024, 0x41),
        compress: true,
        declaredUncompressedSize: 32,
      },
    ])

    const dest = await mkdtemp(join(tmpdir(), 'sp-lied-bomb-'))
    try {
      await assert.rejects(
        () => safeUnzipToDirectory(bomb, dest, { maxFiles: 10, maxBytes: 32 * 1024 }),
      )
      assert.deepEqual(await readdir(dest), [])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('rejects cumulative size across multiple small entries before writing', async () => {
    const zip = buildZip([
      { name: 'a.txt', data: Buffer.alloc(600, 0x61), compress: true },
      { name: 'b.txt', data: Buffer.alloc(600, 0x62), compress: true },
    ])
    const dest = await mkdtemp(join(tmpdir(), 'sp-cumul-'))
    try {
      await assert.rejects(
        () => safeUnzipToDirectory(zip, dest, { maxFiles: 10, maxBytes: 1000 }),
        /exceeds maximum uncompressed size/,
      )
      assert.deepEqual(await readdir(dest), [])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('rejects archives exceeding maxSkillPackFiles before writing', async () => {
    const zip = buildZip([
      { name: '1.txt', data: Buffer.from('1') },
      { name: '2.txt', data: Buffer.from('2') },
      { name: '3.txt', data: Buffer.from('3') },
    ])
    const dest = await mkdtemp(join(tmpdir(), 'sp-count-'))
    try {
      await assert.rejects(
        () => safeUnzipToDirectory(zip, dest, { maxFiles: 2, maxBytes: 1024 }),
        /too many files/,
      )
      assert.deepEqual(await readdir(dest), [])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('rejects symlinks and special Unix file types in zip', async () => {
    const symlinkZip = buildZip([
      { name: 'SKILL.md', data: Buffer.from('/etc/passwd'), unixMode: 0o120777 },
    ])
    const dirSymlinkZip = buildZip([
      { name: 'linkdir/', data: Buffer.from('/etc'), unixMode: 0o120777 },
    ])
    const fifoZip = buildZip([
      { name: 'pipe', data: Buffer.alloc(0), unixMode: 0o010644 },
    ])

    const dest = await mkdtemp(join(tmpdir(), 'sp-sym-'))
    try {
      await assert.rejects(() => safeUnzipToDirectory(symlinkZip, dest), /symlinks are not allowed/)
      await assert.rejects(() => safeUnzipToDirectory(dirSymlinkZip, dest), /symlinks are not allowed/)
      await assert.rejects(() => safeUnzipToDirectory(fifoZip, dest), /unsupported special file/)
      assert.deepEqual(await readdir(dest), [])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('rejects traversal, duplicate, conflicting, and encrypted zip entries', async () => {
    const traversalZip = buildZip([{ name: '../escape.txt', data: Buffer.from('x') }])
    const dupZip = buildZip([
      { name: 'SKILL.md', data: Buffer.from('a') },
      { name: 'SKILL.md', data: Buffer.from('b') },
    ])
    const conflictZip = buildZip([
      { name: 'sub', data: Buffer.from('file') },
      { name: 'sub/child.md', data: Buffer.from('child') },
    ])
    const encryptedZip = buildZip([
      { name: 'SKILL.md', data: Buffer.from('secret'), compress: true, flags: 0x01 },
    ])

    const dest = await mkdtemp(join(tmpdir(), 'sp-bad-'))
    try {
      await assert.rejects(
        () => safeUnzipToDirectory(traversalZip, dest),
        /unsafe zip entry path|invalid relative path/,
      )
      await assert.rejects(() => safeUnzipToDirectory(dupZip, dest), /duplicate or conflicting/)
      await assert.rejects(() => safeUnzipToDirectory(conflictZip, dest), /conflicting zip entry/)
      await assert.rejects(() => safeUnzipToDirectory(encryptedZip, dest), /encrypted/)
      assert.deepEqual(await readdir(dest), [])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('handles glob-like and option-like zip entry names literally without CLI injection', async () => {
    const weirdNames = ['-x', '--help', '*.md', '[a-z].txt', 'a?b.md', 'SKILL.md']
    const zip = buildZip(
      weirdNames.map((name, i) => ({
        name,
        data: Buffer.from(`content-${i}`),
        compress: true,
      })),
    )

    const dest = await mkdtemp(join(tmpdir(), 'sp-weird-'))
    try {
      await safeUnzipToDirectory(zip, dest, { maxFiles: 20, maxBytes: 1024 * 1024 })
      for (const [i, name] of weirdNames.entries()) {
        const content = await readFile(join(dest, name), 'utf8')
        assert.equal(content, `content-${i}`)
      }
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('rejects case-only and NFC/NFD Unicode-normalization duplicate zip entry paths', async () => {
    const caseDupZip = buildZip([
      { name: 'SKILL.md', data: Buffer.from('upper') },
      { name: 'skill.md', data: Buffer.from('lower') },
    ])
    const unicodeDupZip = buildZip([
      { name: 'caf\u00e9.md', data: Buffer.from('nfc') },
      { name: 'cafe\u0301.md', data: Buffer.from('nfd') },
    ])
    const dest = await mkdtemp(join(tmpdir(), 'sp-norm-dup-'))
    try {
      await assert.rejects(
        () => safeUnzipToDirectory(caseDupZip, dest),
        /duplicate or conflicting/,
      )
      await assert.rejects(
        () => safeUnzipToDirectory(unicodeDupZip, dest),
        /duplicate or conflicting/,
      )
      assert.deepEqual(await readdir(dest), [])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('strips setuid/setgid bits while preserving safe executable mode only for Unix/OSX zips', async () => {
    const zip = buildZip([
      { name: 'scripts/run.sh', data: Buffer.from('#!/bin/sh\n'), unixMode: 0o104755, hostOs: 3 },
      { name: 'scripts/dos.txt', data: Buffer.from('hello\n'), unixMode: 0o100755, hostOs: 0 },
    ])
    const dest = await mkdtemp(join(tmpdir(), 'sp-mode-'))
    try {
      await safeUnzipToDirectory(zip, dest)
      const unixSt = await stat(join(dest, 'scripts/run.sh'))
      assert.equal(unixSt.mode & 0o6000, 0) // no setuid/setgid
      assert.notEqual(unixSt.mode & 0o100, 0) // executable bit preserved for Unix entry
      const dosSt = await stat(join(dest, 'scripts/dos.txt'))
      assert.equal(dosSt.mode & 0o111, 0) // non-Unix entry must not become executable
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })
})

describe('git-url and git-clone hardening', () => {
  it('rejects flag-like and traversal git refs', () => {
    for (const bad of ['--help', '-u', '../main', 'main..dev', 'HEAD@{0}', 'branch.lock', '/main', 'main/']) {
      assert.throws(() => assertSafeGitRef(bad), /invalid git ref/)
    }
    assert.doesNotThrow(() => assertSafeGitRef('main'))
    assert.doesNotThrow(() => assertSafeGitRef('release/v1.2.3+build1'))
    assert.doesNotThrow(() => assertSafeGitRef('0123456789abcdef0123456789abcdef01234567'))
  })

  it('rejects non-https, embedded credentials, metadata, and private IP git URLs', async () => {
    await assert.rejects(
      () => assertAllowedGitRepoUrl('file:///etc/passwd'),
      /must use https/,
    )
    await assert.rejects(
      () => assertAllowedGitRepoUrl('http://github.com/org/repo.git'),
      /must use https/,
    )
    await assert.rejects(
      () => assertAllowedGitRepoUrl('https://user:pass@github.com/org/repo.git'),
      /must not embed credentials/,
    )
    for (const blocked of [
      'https://169.254.169.254/latest/meta-data',
      'https://metadata.google.internal/repo.git',
      'https://metadata.google.internal./repo.git',
      'https://metadata.google/repo.git',
      'https://localhost/repo.git',
      'https://localhost./repo.git',
      'https://sub.localhost/repo.git',
      'https://sub.localhost./repo.git',
      'https://127.0.0.1/repo.git',
      'https://10.0.0.1/repo.git',
      'https://172.16.0.1/repo.git',
      'https://192.168.1.1/repo.git',
      'https://[::1]/repo.git',
      'https://[::ffff:127.0.0.1]/repo.git',
      'https://[2606:50c0:8000::154]/repo.git',
    ]) {
      await assert.rejects(() =>
        assertAllowedGitRepoUrl(blocked, async () => [{ address: '93.184.216.34', family: 4 }]),
      )
    }
  })

  it('blocks loopback, trailing-dot, and IPv4-mapped IPv6 URLs even when GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1', async () => {
    const prev = process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
    process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'
    try {
      const publicStub = async () => [{ address: '93.184.216.34', family: 4 as const }]
      await assert.rejects(() => assertAllowedGitRepoUrl('https://127.0.0.1/repo.git', publicStub))
      await assert.rejects(() => assertAllowedGitRepoUrl('https://localhost/repo.git', publicStub))
      await assert.rejects(() => assertAllowedGitRepoUrl('https://localhost./repo.git', publicStub))
      await assert.rejects(() => assertAllowedGitRepoUrl('https://sub.localhost./repo.git', publicStub))
      await assert.rejects(() =>
        assertAllowedGitRepoUrl('https://metadata.google.internal./repo.git', publicStub),
      )
      await assert.rejects(() =>
        assertAllowedGitRepoUrl('https://[::ffff:127.0.0.1]/repo.git', publicStub),
      )
      await assert.rejects(() =>
        assertAllowedGitRepoUrl('https://rebind.example/repo.git', async () => [
          { address: '127.0.0.1', family: 4 },
        ]),
      )
      await assert.rejects(() =>
        assertAllowedGitRepoUrl('https://rebind-v6.example/repo.git', async () => [
          { address: '::ffff:7f00:1', family: 6 },
        ]),
      )
    } finally {
      if (prev === undefined) delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
      else process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = prev
    }
  })

  it('rejects hostnames resolving to private or mixed public+private IPs', async () => {
    await assert.rejects(() =>
      assertAllowedGitRepoUrl('https://evil.example/repo.git', async () => [
        { address: '10.0.0.5', family: 4 },
      ]),
    )
    await assert.rejects(() =>
      assertAllowedGitRepoUrl('https://mixed.example/repo.git', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]),
    )
    await assert.rejects(() =>
      assertAllowedGitRepoUrl('https://v6priv.example/repo.git', async () => [
        { address: 'fe80::1', family: 6 },
      ]),
    )
  })

  it('returns pinned IPv4 and IPv6 addresses for port-443 HTTPS git repos and rejects non-443 ports', async () => {
    const v4 = await assertAllowedGitRepoUrl('https://github.com/org/repo.git', async () => [
      { address: '140.82.121.4', family: 4 },
    ])
    assert.equal(v4.host, 'github.com')
    assert.equal(v4.port, 443)
    assert.deepEqual(v4.pinnedAddress, { address: '140.82.121.4', family: 4 })

    const v6 = await assertAllowedGitRepoUrl('https://git.example:443/org/repo.git', async () => [
      { address: '2606:50c0:8000::154', family: 6 },
    ])
    assert.equal(v6.host, 'git.example')
    assert.equal(v6.port, 443)
    assert.deepEqual(v6.pinnedAddress, { address: '2606:50c0:8000::154', family: 6 })

    await assert.rejects(
      () =>
        assertAllowedGitRepoUrl('https://git.example:8443/org/repo.git', async () => [
          { address: '93.184.216.34', family: 4 },
        ]),
      GitUrlError,
    )
  })

  it('builds hardened git config flags (local CONNECT proxy, no redirects, https-only, no symlinks/hooks)', () => {
    const args = buildGitCloneConfigArgs('http://127.0.0.1:41234')
    assert.ok(args.includes('http.proxy=http://127.0.0.1:41234'))
    assert.ok(!args.some((a) => a.includes('curloptResolve')))
    assert.ok(args.includes('http.followRedirects=false'))
    assert.ok(args.includes('protocol.allow=never'))
    assert.ok(args.includes('protocol.https.allow=always'))
    assert.ok(args.includes('core.symlinks=false'))
    assert.ok(args.includes('core.hooksPath=/dev/null'))
    assert.ok(args.includes('core.fsmonitor=false'))
  })

  it('strips API secrets and proxy env vars from git child process environment', () => {
    const saved = {
      CHECKRAIL_CREDENTIAL_KEK: process.env.CHECKRAIL_CREDENTIAL_KEK,
      DATABASE_URL: process.env.DATABASE_URL,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
      DEVICE_JWT_SECRET: process.env.DEVICE_JWT_SECRET,
      MCP_OAUTH_PRIVATE_KEY: process.env.MCP_OAUTH_PRIVATE_KEY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    }
    process.env.CHECKRAIL_CREDENTIAL_KEK = 'super-secret-kek'
    process.env.DATABASE_URL = 'postgresql://secret:pw@db/prod'
    process.env.BETTER_AUTH_SECRET = 'super-secret-auth'
    process.env.DEVICE_JWT_SECRET = 'super-secret-jwt'
    process.env.MCP_OAUTH_PRIVATE_KEY = 'super-secret-pem'
    process.env.HTTP_PROXY = 'http://evil-proxy:8080'
    process.env.HTTPS_PROXY = 'http://evil-proxy:8080'
    process.env.ALL_PROXY = 'http://evil-proxy:8080'
    process.env.NO_PROXY = '*'
    try {
      const childEnv = buildGitChildEnv('/tmp/isolated-home')
      assert.equal(childEnv.GIT_TERMINAL_PROMPT, '0')
      assert.equal(childEnv.GIT_CONFIG_NOSYSTEM, '1')
      assert.equal(childEnv.GIT_CONFIG_GLOBAL, '/dev/null')
      assert.equal(childEnv.HOME, '/tmp/isolated-home')
      for (const secretKey of Object.keys(saved)) {
        assert.equal(childEnv[secretKey], undefined, `${secretKey} must not leak to git env`)
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('routes git HTTPS traffic through the CONNECT proxy to the pinned IP without OS DNS and rejects mismatched targets with 403', async () => {
    const receivedChunks: Buffer[] = []
    let connectionCount = 0
    const target = createNetServer((sock) => {
      connectionCount += 1
      sock.once('data', (chunk) => {
        receivedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        sock.destroy()
      })
      sock.on('error', () => {})
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
    const targetPort = (target.address() as AddressInfo).port
    const pinnedHost = 'nonexistent-pinned-host.invalid'
    const proxy = await startPinnedConnectProxy(pinnedHost, targetPort, '127.0.0.1')
    const homeDir = await mkdtemp(join(tmpdir(), 'sp-git-proxy-'))

    const rawProxyRequest = (payload: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
          sock.write(payload)
        })
        const chunks: Buffer[] = []
        sock.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        sock.on('error', reject)
      })

    try {
      // Mismatched CONNECT targets and plain HTTP requests must return 403 without dialing target.
      const wrongHost = await rawProxyRequest('CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n')
      assert.match(wrongHost, /^HTTP\/1\.1 403 Forbidden/)
      const wrongPort = await rawProxyRequest(
        `CONNECT ${pinnedHost}:9999 HTTP/1.1\r\nHost: ${pinnedHost}:9999\r\n\r\n`,
      )
      assert.match(wrongPort, /^HTTP\/1\.1 403 Forbidden/)
      const plainGet = await rawProxyRequest('GET http://evil.example/ HTTP/1.1\r\nHost: evil.example\r\n\r\n')
      assert.match(plainGet, /^HTTP\/1\.1 403 Forbidden/)
      assert.equal(connectionCount, 0)

      // Real git process connecting to an unresolvable .invalid host must reach our pinned 127.0.0.1 listener via CONNECT.
      await assert.rejects(() =>
        runGit(
          [
            ...buildGitCloneConfigArgs(proxy.proxyUrl),
            'ls-remote',
            '--',
            `https://${pinnedHost}:${targetPort}/org/repo.git`,
          ],
          { env: buildGitChildEnv(homeDir), timeoutMs: 5_000 },
        ),
      )
      assert.ok(connectionCount >= 1, 'git must connect to pinned IP through CONNECT proxy')
      const handshake = Buffer.concat(receivedChunks)
      assert.ok(
        handshake.includes(Buffer.from(pinnedHost, 'utf8')),
        'TLS ClientHello SNI should carry the original hostname',
      )
    } finally {
      await proxy.close()
      await new Promise<void>((resolve) => target.close(() => resolve()))
      await rm(homeDir, { recursive: true, force: true })
    }
  })

  it('CONNECT proxy flushes large upstream payloads cleanly on EOF and delivers 502 when upstream refuses connection', async () => {
    const expectedPayload = Buffer.alloc(512 * 1024, 0x5a)
    const target = createNetServer((sock) => {
      sock.on('error', () => {})
      sock.end(expectedPayload)
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
    const targetPort = (target.address() as AddressInfo).port
    const proxy = await startPinnedConnectProxy('bulk.invalid', targetPort, '127.0.0.1')

    // Also reserve and immediately close a port so connecting to it triggers ECONNREFUSED -> 502.
    const closedServer = createNetServer()
    await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve))
    const closedPort = (closedServer.address() as AddressInfo).port
    await new Promise<void>((resolve) => closedServer.close(() => resolve()))
    const badProxy = await startPinnedConnectProxy('down.invalid', closedPort, '127.0.0.1')

    try {
      const received = await new Promise<Buffer>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
          sock.write(`CONNECT bulk.invalid:${targetPort} HTTP/1.1\r\nHost: bulk.invalid:${targetPort}\r\n\r\n`)
        })
        const chunks: Buffer[] = []
        sock.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        sock.on('end', () => resolve(Buffer.concat(chunks)))
        sock.on('error', reject)
      })
      const headerEnd = received.indexOf('\r\n\r\n')
      assert.ok(headerEnd > 0)
      assert.match(received.subarray(0, headerEnd).toString('utf8'), /^HTTP\/1\.1 200 Connection Established/)
      const body = received.subarray(headerEnd + 4)
      assert.equal(body.length, expectedPayload.length, 'must not truncate buffered bytes on upstream EOF')
      assert.ok(body.equals(expectedPayload))

      const badResp = await new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: badProxy.port }, () => {
          sock.write(`CONNECT down.invalid:${closedPort} HTTP/1.1\r\nHost: down.invalid:${closedPort}\r\n\r\n`)
        })
        const chunks: Buffer[] = []
        sock.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        sock.on('error', reject)
      })
      assert.match(badResp, /^HTTP\/1\.1 502 Bad Gateway/)
    } finally {
      await proxy.close()
      await badProxy.close()
      await new Promise<void>((resolve) => target.close(() => resolve()))
    }
  })

  it('enforces per-org clone slot fairness, reserved marketplace slot, and single overall deadline', async () => {
    const prevGlobal = process.env.SKILL_PACK_MAX_CONCURRENT_CLONES
    const prevPerOrg = process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG
    process.env.SKILL_PACK_MAX_CONCURRENT_CLONES = '4'
    process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG = '1'
    try {
      const releases: (() => void)[] = []
      const holdSlot = async (opts: { organizationId: string; sourceKind?: 'git' | 'registry' | 'marketplace' }) => {
        let entered!: () => void
        const enteredP = new Promise<void>((r) => {
          entered = r
        })
        let release!: () => void
        const releaseP = new Promise<void>((r) => {
          release = r
        })
        releases.push(release)
        const p = withGitCloneSlot(
          async () => {
            entered()
            await releaseP
            return opts.organizationId
          },
          opts,
        )
        await enteredP
        return { promise: p }
      }

      // Org A holds 1 slot: Org A's second concurrent clone is rejected, while Org B succeeds.
      const orgA = await holdSlot({ organizationId: 'org-a', sourceKind: 'git' })
      await assert.rejects(
        () => withGitCloneSlot(async () => 'org-a-2', { organizationId: 'org-a', sourceKind: 'git' }),
        GitConcurrencyLimitError,
      )
      const orgB = await holdSlot({ organizationId: 'org-b', sourceKind: 'git' })
      const orgC = await holdSlot({ organizationId: 'org-c', sourceKind: 'registry' })

      // 3 of 4 global slots are used by non-marketplace orgs: Org D (git) is rejected,
      // while Org E (marketplace) succeeds using the 4th reserved marketplace slot.
      await assert.rejects(
        () => withGitCloneSlot(async () => 'org-d', { organizationId: 'org-d', sourceKind: 'git' }),
        GitConcurrencyLimitError,
      )
      assert.equal(
        await withGitCloneSlot(async () => 'org-e-mkt', {
          organizationId: 'org-e',
          sourceKind: 'marketplace',
        }),
        'org-e-mkt',
      )

      for (const r of releases) r()
      assert.deepEqual(
        await Promise.all([orgA.promise, orgB.promise, orgC.promise]),
        ['org-a', 'org-b', 'org-c'],
      )

      // Overall deadline helper caps per-step timeout and fails immediately once expired.
      assert.equal(remainingStepTimeoutMs(10_500, 10_000), 500)
      assert.equal(remainingStepTimeoutMs(100_000, 10_000), 30_000)
      assert.throws(() => remainingStepTimeoutMs(10_000, 10_000), /timed out/)
    } finally {
      if (prevGlobal === undefined) delete process.env.SKILL_PACK_MAX_CONCURRENT_CLONES
      else process.env.SKILL_PACK_MAX_CONCURRENT_CLONES = prevGlobal
      if (prevPerOrg === undefined) delete process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG
      else process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG = prevPerOrg
    }
  })

  it('bounds the work inside a clone slot by the deadline and keeps the slot until the work settles', async () => {
    const prev = process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG
    process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG = '1'
    let finish: (() => void) | undefined
    try {
      const slow = new Promise<void>((r) => {
        finish = r
      })
      await assert.rejects(
        () => withGitCloneSlot(() => slow, { organizationId: 'org-deadline', deadlineAt: Date.now() + 50 }),
        (err: Error) => err instanceof GitCloneError && /timed out/.test(err.message),
      )
      // Timed out, but the work is still running: the org's slot is still taken.
      await assert.rejects(
        () => withGitCloneSlot(async () => 'x', { organizationId: 'org-deadline' }),
        GitConcurrencyLimitError,
      )
      finish!()
      await slow
      await new Promise((r) => setImmediate(r))
      assert.equal(await withGitCloneSlot(async () => 'free', { organizationId: 'org-deadline' }), 'free')
      // Work that finishes in time returns normally.
      assert.equal(await withGitCloneSlot(async () => 'fast', { deadlineAt: Date.now() + 1_000 }), 'fast')
    } finally {
      finish?.() // release the slot even if an assertion above failed
      if (prev === undefined) delete process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG
      else process.env.SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG = prev
    }
  })

  it('enforces SKILL_PACK_MAX_CONCURRENT_CLONES and resets slot counter after success and failure', async () => {
    const prev = process.env.SKILL_PACK_MAX_CONCURRENT_CLONES
    process.env.SKILL_PACK_MAX_CONCURRENT_CLONES = '1'
    try {
      let releaseFirst!: () => void
      const firstReady = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let enteredFirst!: () => void
      const hasEnteredFirst = new Promise<void>((resolve) => {
        enteredFirst = resolve
      })

      const first = withGitCloneSlot(async () => {
        enteredFirst()
        await firstReady
        return 'ok-1'
      })
      await hasEnteredFirst

      await assert.rejects(
        () => withGitCloneSlot(async () => 'should-not-run'),
        GitConcurrencyLimitError,
      )

      releaseFirst()
      assert.equal(await first, 'ok-1')

      // Counter reset after success
      assert.equal(await withGitCloneSlot(async () => 'ok-2'), 'ok-2')

      // Counter reset after failure
      await assert.rejects(
        () =>
          withGitCloneSlot(async () => {
            throw new Error('simulated mkdtemp failure')
          }),
        /simulated mkdtemp failure/,
      )
      assert.equal(await withGitCloneSlot(async () => 'ok-after-error'), 'ok-after-error')
    } finally {
      if (prev === undefined) delete process.env.SKILL_PACK_MAX_CONCURRENT_CLONES
      else process.env.SKILL_PACK_MAX_CONCURRENT_CLONES = prev
    }
  })

  it('terminates git process group on GIT_TIMEOUT and GIT_SIZE_LIMIT without hanging', async () => {
    const tarpitSockets = new Set<Socket>()
    const tarpit = createNetServer((sock) => {
      tarpitSockets.add(sock)
      sock.on('close', () => tarpitSockets.delete(sock))
      sock.on('error', () => {})
      // Hold connection open silently to simulate a stalled remote.
    })
    await new Promise<void>((resolve) => tarpit.listen(0, '127.0.0.1', resolve))
    const tarpitPort = (tarpit.address() as AddressInfo).port
    const host = 'tarpit.invalid'
    const proxy = await startPinnedConnectProxy(host, tarpitPort, '127.0.0.1')
    const tmpDir = await mkdtemp(join(tmpdir(), 'sp-git-guard-'))
    const watchDir = join(tmpDir, 'watch')
    await mkdir(watchDir, { recursive: true })
    await writeFile(join(watchDir, 'big.bin'), Buffer.alloc(2048, 0x41))

    try {
      const startTimeout = Date.now()
      let timeoutErr: unknown
      try {
        await runGit(
          [
            ...buildGitCloneConfigArgs(proxy.proxyUrl),
            'ls-remote',
            '--',
            `https://${host}:${tarpitPort}/org/repo.git`,
          ],
          { env: buildGitChildEnv(tmpDir), timeoutMs: 300 },
        )
      } catch (e) {
        timeoutErr = e
      }
      assert.ok(Date.now() - startTimeout < 4_000, 'timeout kill must not hang on git-remote-https')
      assert.equal((timeoutErr as { code?: string })?.code, 'GIT_TIMEOUT')
      assert.match(translateGitError(timeoutErr).message, /timed out/)

      const startSize = Date.now()
      let sizeErr: unknown
      try {
        await runGit(
          [
            ...buildGitCloneConfigArgs(proxy.proxyUrl),
            'ls-remote',
            '--',
            `https://${host}:${tarpitPort}/org/repo.git`,
          ],
          {
            env: buildGitChildEnv(tmpDir),
            timeoutMs: 5_000,
            watchDir,
            maxDirBytes: 512,
            sizePollMs: 50,
          },
        )
      } catch (e) {
        sizeErr = e
      }
      assert.ok(Date.now() - startSize < 4_000, 'size limit kill must not hang on git-remote-https')
      assert.equal((sizeErr as { code?: string })?.code, 'GIT_SIZE_LIMIT')
      assert.match(translateGitError(sizeErr).message, /maximum allowed size/)
    } finally {
      for (const s of tarpitSockets) s.destroy()
      await proxy.close()
      await new Promise<void>((resolve) => tarpit.close(() => resolve()))
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('redacts raw git stderr from GitCloneError returned to API callers', () => {
    const internal = Object.assign(new Error('git exited with code 128'), {
      code: 'GIT_EXIT_NONZERO',
      stderr: 'fatal: unable to access https://secret:token@10.0.0.5/internal/repo.git: Connection refused',
      exitCode: 128,
    })
    const err = translateGitError(internal)
    assert.ok(err instanceof GitCloneError)
    assert.doesNotMatch(err.message, /10\.0\.0\.5/)
    assert.doesNotMatch(err.message, /secret|token|Connection refused/)
    assert.match(err.message, /git clone failed/)
  })

  it('withGitClone blocks private URLs before spawning git', async () => {
    await assert.rejects(
      () => withGitClone('https://127.0.0.1/org/repo.git', 'main', async () => 'never'),
    )
  })
})
