import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertSafeUpstreamUrl, UpstreamUrlBlockedError } from '../src/upstream/ssrf.js'

const resolvesTo = (address: string, family: 4 | 6 = 4) => async () => [{ address, family }]

test('assertSafeUpstreamUrl allows a hostname that resolves to a public address', async () => {
  const { url, pinnedAddress } = await assertSafeUpstreamUrl(
    'https://api.example.com/mcp',
    resolvesTo('93.184.216.34'),
  )
  assert.equal(url.hostname, 'api.example.com')
  assert.deepEqual(pinnedAddress, { address: '93.184.216.34', family: 4 })
})

test('assertSafeUpstreamUrl blocks metadata and private IP literals', async () => {
  const prev = process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
  process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '0'
  try {
    for (const bad of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://192.168.1.1/',
      'http://127.0.0.1:8080/',
      'http://metadata.google.internal/',
      'file:///etc/passwd',
      'http://user:pass@example.com/',
      'http://2130706433/',
    ]) {
      await assert.rejects(assertSafeUpstreamUrl(bad), UpstreamUrlBlockedError)
    }
  } finally {
    if (prev === undefined) delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
    else process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = prev
  }
})

test('assertSafeUpstreamUrl blocks a hostname that resolves to a private address', async () => {
  for (const [address, family] of [
    ['10.0.0.5', 4],
    ['192.168.1.1', 4],
    ['127.0.0.1', 4],
    ['fd00::1', 6],
  ] as const) {
    await assert.rejects(
      assertSafeUpstreamUrl('http://internal-alias.example/', resolvesTo(address, family)),
      UpstreamUrlBlockedError,
    )
  }
})

test('assertSafeUpstreamUrl blocks a hostname when any resolved address is private', async () => {
  await assert.rejects(
    assertSafeUpstreamUrl('http://mixed.example/', async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]),
    UpstreamUrlBlockedError,
  )
})

test('assertSafeUpstreamUrl blocks a hostname that fails to resolve', async () => {
  await assert.rejects(
    assertSafeUpstreamUrl('http://nowhere.example/', async () => {
      throw new Error('ENOTFOUND')
    }),
    UpstreamUrlBlockedError,
  )
})

test('assertSafeUpstreamUrl allows loopback when GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1', async () => {
  const prev = process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
  process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'
  try {
    const { url, pinnedAddress } = await assertSafeUpstreamUrl('http://127.0.0.1:9999/')
    assert.equal(url.hostname, '127.0.0.1')
    assert.deepEqual(pinnedAddress, { address: '127.0.0.1', family: 4 })
  } finally {
    if (prev === undefined) delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
    else process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = prev
  }
})
