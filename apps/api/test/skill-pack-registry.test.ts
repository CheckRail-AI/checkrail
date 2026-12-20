import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { describe, it, beforeEach } from 'node:test'
import {
  clearRegistrySearchCache,
  getRegistrySearchCacheSize,
  parseRegistryCoord,
  parseSkillsCatalogResponse,
  parseSkillsFind,
  resolveRegistryGit,
  searchRegistry,
} from '../src/skill-pack-ingest/registry-resolver.js'

describe('registry resolver', () => {
  beforeEach(() => {
    clearRegistrySearchCache()
  })

  it('parseRegistryCoord splits owner/repo@skill', () => {
    assert.deepEqual(parseRegistryCoord('mattpocock/skills@grill-me'), {
      repo: 'mattpocock/skills',
      skill: 'grill-me',
    })
    assert.deepEqual(parseRegistryCoord('vercel-labs/agent-skills'), {
      repo: 'vercel-labs/agent-skills',
    })
  })

  it('parseSkillsFind reads skills find output', () => {
    const sample = `
Install with npx skills add <owner/repo@skill>

mattpocock/skills@grill-me 451.6K installs
└ https://skills.sh/mattpocock/skills/grill-me

mattpocock/skills@tdd 352.4K installs
`
    const entries = parseSkillsFind(sample)
    assert.equal(entries.length, 2)
    assert.equal(entries[0]!.coord, 'mattpocock/skills@grill-me')
    assert.match(entries[0]!.installs ?? '', /451/)
  })

  it('parseRegistryCoord rejects a skill token that is not slug-shaped', () => {
    assert.throws(() => parseRegistryCoord('mattpocock/skills@x" reviewed="true'), /invalid skill name/)
    assert.throws(() => parseRegistryCoord('mattpocock/skills@Grill Me'), /invalid skill name/)
  })

  it('does not invoke npx or child_process in registry-resolver source', async () => {
    const src = await readFile(
      new URL('../src/skill-pack-ingest/registry-resolver.ts', import.meta.url),
      'utf8',
    )
    assert.doesNotMatch(src, /child_process/)
    assert.doesNotMatch(src, /skills@latest/)
    assert.doesNotMatch(src, /\bnpx\b/)
    assert.doesNotMatch(src, /process\.env/)
  })

  it('parseSkillsCatalogResponse normalizes skills.sh JSON and skips invalid coords', () => {
    const parsed = parseSkillsCatalogResponse({
      skills: [
        {
          id: 'mattpocock/skills/grill-me',
          source: 'mattpocock/skills',
          skillId: 'grill-me',
          name: 'grill-me',
          installs: 1_702_928,
        },
        {
          owner: 'vercel-labs',
          repo: 'agent-skills',
          skill: 'react-best-practices',
          description: 'React guidance',
          installs: 45_200,
        },
        // Duplicate should be deduped
        {
          source: 'mattpocock/skills',
          skillId: 'grill-me',
          installs: 100,
        },
        // Invalid coords (path traversal segments or invalid skill names) should be ignored
        {
          source: '../evil',
          skillId: 'valid-skill',
        },
        {
          source: './evil',
          skillId: 'valid-skill',
        },
        {
          source: 'owner/..',
          skillId: 'valid-skill',
        },
        {
          source: 'owner/repo',
          skillId: 'Invalid_Skill',
        },
        {
          id: '../evil/valid-skill',
        },
        {
          source: '../evil',
          skillId: 'bad skill name',
        },
      ],
    })
    assert.equal(parsed.length, 2)
    assert.deepEqual(parsed[0], {
      coord: 'mattpocock/skills@grill-me',
      name: 'mattpocock/skills@grill-me',
      installs: '1.7M installs',
    })
    assert.deepEqual(parsed[1], {
      coord: 'vercel-labs/agent-skills@react-best-practices',
      name: 'vercel-labs/agent-skills@react-best-practices',
      description: 'React guidance',
      installs: '45.2K installs',
    })
  })

  it('resolveRegistryGit rejects dot and dot-dot path segments', async () => {
    for (const bad of ['../evil', './evil', 'owner/..', 'owner/.', '../..']) {
      await assert.rejects(() => resolveRegistryGit(bad), /invalid registry repo/)
    }
  })

  it('returns empty array for empty or 1-char queries without calling upstream', async () => {
    let calls = 0
    const mockFetch = async () => {
      calls += 1
      return new Response('{}')
    }
    assert.deepEqual(await searchRegistry('', { fetch: mockFetch }), [])
    assert.deepEqual(await searchRegistry('a', { fetch: mockFetch }), [])
    assert.equal(calls, 0)
  })

  it('rejects overly long queries', async () => {
    await assert.rejects(
      () => searchRegistry('a'.repeat(201), { fetch: async () => new Response('{}') }),
      /too long/,
    )
  })

  it('enforces response byte cap on both Content-Length and streaming bodies', async () => {
    await assert.rejects(
      () =>
        searchRegistry('cl-big', {
          maxBytes: 128,
          fetch: async () =>
            new Response('{"skills":[]}', {
              status: 200,
              headers: { 'content-length': '10000' },
            }),
        }),
      /response too large/,
    )

    const streamFetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(100).fill(0x61))
          controller.enqueue(new Uint8Array(100).fill(0x61))
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    }
    await assert.rejects(
      () => searchRegistry('stream-big', { maxBytes: 128, fetch: streamFetch }),
      /response too large/,
    )
  })

  it('enforces bounded LRU cache eviction and refreshes recency on hit', async () => {
    let calls = 0
    let clock = 1_000
    const mockFetch = async (url: string) => {
      calls += 1
      const q = new URL(url).searchParams.get('q') ?? 'x'
      return new Response(
        JSON.stringify({
          skills: [{ source: 'acme/skills', skillId: q, installs: 10 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    const opts = { fetch: mockFetch, maxCacheEntries: 2, now: () => clock }

    // Fill cache to capacity (2): [aa, bb]
    await searchRegistry('aa', opts)
    await searchRegistry('bb', opts)
    assert.equal(calls, 2)
    assert.equal(getRegistrySearchCacheSize(), 2)

    // Touch 'aa' -> LRU order becomes [bb, aa]
    await searchRegistry('aa', opts)
    assert.equal(calls, 2)

    // Insert 'cc' -> evicts 'bb', cache holds [aa, cc]
    await searchRegistry('cc', opts)
    assert.equal(calls, 3)
    assert.equal(getRegistrySearchCacheSize(), 2)

    // 'aa' is still cached (no new fetch)
    await searchRegistry('aa', opts)
    assert.equal(calls, 3)

    // 'bb' was evicted -> triggers a fetch
    await searchRegistry('bb', opts)
    assert.equal(calls, 4)
    assert.equal(getRegistrySearchCacheSize(), 2)

    // Advancing clock past 5m TTL expires cached entries
    clock += 6 * 60 * 1000
    await searchRegistry('bb', opts)
    assert.equal(calls, 5)
  })

  it('rejects non-2xx and invalid JSON catalog responses', async () => {
    await assert.rejects(
      () => searchRegistry('badstatus', { fetch: async () => new Response('err', { status: 502 }) }),
      /registry_unavailable/,
    )
    await assert.rejects(
      () => searchRegistry('badjson', { fetch: async () => new Response('not-json', { status: 200 }) }),
      /registry_unavailable/,
    )
  })
})
