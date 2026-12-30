import { strict as assert } from 'node:assert'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { readInstallConfig, saveUpdateCheck } from '../src/lib/install-config.js'
import { isOlder, knownReleases, newerReleases, parseReleases, resetUpdatesForTests } from '../src/lib/updates.js'

const release = (tag_name: string, body = '', extra = {}) => ({
  tag_name,
  body,
  published_at: '2026-12-01T00:00:00Z',
  draft: false,
  prerelease: false,
  ...extra,
})

describe('releases', () => {
  const list = parseReleases([
    release('v0.9.0', '### Fixed\n\n* **security:** refuse a forged header ([#1](https://x))\n* **api:** other'),
    release('v0.10.0', '### ⚠ BREAKING CHANGES\n\n* **api:** set NEW_VAR'),
    release('v0.7.0', '### Breaking changes\n\n* edited by hand'),
    release('v0.8.0', '### Fixed\n\n* **docs:** explain **security:** scopes'),
    release('v0.11.0', '', { draft: true }),
    release('v0.12.0-rc.1'),
    release('nightly"><script>'),
  ])

  it('sorts by version, flags security and breaking, skips anything but a plain release', () => {
    assert.deepEqual(
      list.map((r) => [r.version, r.security, r.breaking]),
      [
        ['0.10.0', false, true],
        ['0.9.0', true, false],
        ['0.8.0', false, false],
        ['0.7.0', false, true],
      ],
    )
  })

  it('calls a version older only when both sides are plain releases', () => {
    assert.equal(isOlder('0.9.0', '0.10.0'), true)
    assert.equal(isOlder('0.10.0', '0.10.0'), false)
    assert.equal(isOlder('0.11.0', '0.10.0'), false)
    assert.equal(isOlder('dev', '0.10.0'), false)
    assert.equal(isOlder('0.9.0', null), false)
  })

  it('names only newer releases whose images have had time to be pushed', () => {
    assert.deepEqual(newerReleases(list, '0.8.0').map((r) => r.version), ['0.10.0', '0.9.0'])
    assert.deepEqual(newerReleases(list, '0.10.0'), [])
    assert.deepEqual(newerReleases(list, null), [])
    assert.deepEqual(newerReleases(list, '0.8.0', Date.parse('2026-12-01T00:30:00Z')), [])
  })
})

describe('daily check', () => {
  afterEach(() => {
    mock.restoreAll()
    mock.timers.reset()
    resetUpdatesForTests()
  })

  it('asks once a day, retries a failure after an hour, and keeps the last answer', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T00:00:00Z') })
    mock.method(console, 'warn', () => undefined)
    let up = true
    const fetched = mock.method(globalThis, 'fetch', async () => {
      if (!up) throw new Error('offline')
      return Response.json([release('v1.0.0')])
    })
    await Promise.all([knownReleases(), knownReleases()])
    await knownReleases()
    assert.equal(fetched.mock.callCount(), 1)

    up = false
    mock.timers.tick(24 * 60 * 60 * 1000)
    assert.equal((await knownReleases())?.releases[0]?.version, '1.0.0')
    await knownReleases()
    assert.equal(fetched.mock.callCount(), 2)
    mock.timers.tick(60 * 60 * 1000)
    await knownReleases()
    assert.equal(fetched.mock.callCount(), 3)

    // What leaves the server: the product name, nothing about the install.
    const [url, init] = fetched.mock.calls[0]!.arguments as unknown as [string, RequestInit]
    assert.equal(url, 'https://api.github.com/repos/CheckRail-AI/checkrail/releases?per_page=30')
    assert.deepEqual(init.headers, { accept: 'application/vnd.github+json', 'user-agent': 'CheckRail' })
  })
})

describe('config.yaml', () => {
  const previous = process.env.BLOB_LOCAL_ROOT
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'checkrail-config-'))
    file = path.join(dir, 'config.yaml')
    process.env.BLOB_LOCAL_ROOT = dir
  })
  afterEach(async () => {
    if (previous === undefined) delete process.env.BLOB_LOCAL_ROOT
    else process.env.BLOB_LOCAL_ROOT = previous
    await rm(dir, { recursive: true, force: true })
  })

  it('is on without a file, and creates one on the first save', async () => {
    assert.deepEqual(await readInstallConfig(), { updateCheck: true, locked: null })
    await saveUpdateCheck(false)
    assert.deepEqual(await readInstallConfig(), { updateCheck: false, locked: null })
    assert.match(await readFile(file, 'utf8'), /^# .*console.*\n+updateCheck: false\n$/)
  })

  it('can be saved when it only says null', async () => {
    for (const text of ['null\n', '~\n', '# ours\n']) {
      await writeFile(file, text)
      assert.deepEqual(await readInstallConfig(), { updateCheck: true, locked: null }, text)
      await saveUpdateCheck(false)
      assert.deepEqual(await readInstallConfig(), { updateCheck: false, locked: null }, text)
    }
  })

  it("keeps the operator's comments and other keys", async () => {
    await writeFile(file, '# ours\nother: 1 # note\nupdateCheck: true\n')
    await saveUpdateCheck(false)
    assert.equal(await readFile(file, 'utf8'), '# ours\nother: 1 # note\nupdateCheck: false\n')
  })

  it('stays off, and leaves the file alone, when it cannot be understood', async () => {
    for (const text of ['updateCheck: off\n', 'updateCheck: [\n', '- a\n']) {
      await writeFile(file, text)
      assert.deepEqual(await readInstallConfig(), { updateCheck: false, locked: 'invalid' }, text)
      await assert.rejects(saveUpdateCheck(true))
      assert.equal(await readFile(file, 'utf8'), text)
    }
  })

  it('is locked when the file is read-only', { skip: process.getuid?.() === 0 }, async () => {
    await writeFile(file, 'updateCheck: true\n')
    await chmod(file, 0o444)
    assert.deepEqual(await readInstallConfig(), { updateCheck: true, locked: 'read_only' })
    await assert.rejects(saveUpdateCheck(false))
  })
})
