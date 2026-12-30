import { strict as assert } from 'node:assert'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-test-device-secret'
if (!process.env.MCP_OAUTH_PRIVATE_KEY) {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  process.env.MCP_OAUTH_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
}

const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { buildApp } = await import('../src/app.js')

describe('GET /v1/version', () => {
  const app = buildApp()
  const released = readFileSync(new URL('../../../version.txt', import.meta.url), 'utf8').trim()
  const previous = env.gatewayInternalUrl
  const getSession = auth.api.getSession
  let gateway: Server
  let body = '{}'
  let status = 200

  before(async () => {
    gateway = createServer((req, res) => res.writeHead(req.url === '/health/detail' ? status : 404).end(body))
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  })
  after(() => {
    Object.assign(env, { gatewayInternalUrl: previous })
    Object.assign(auth.api, { getSession })
    gateway.close()
  })
  const read = async () => (await app.request('/v1/version')).json()

  it('refuses a signed-out caller', async () => {
    assert.equal((await app.request('/v1/version')).status, 401)
  })

  it('reports the release, and the gateway in each state', async () => {
    Object.assign(auth.api, { getSession: async () => ({ user: { id: 'u' }, session: { id: 's' } }) })

    Object.assign(env, { gatewayInternalUrl: undefined })
    const none = await read()
    assert.equal(none.api.version, released)
    assert.deepEqual(none.gateway, { status: 'not_configured' })

    Object.assign(env, { gatewayInternalUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}` })
    body = JSON.stringify({ ok: true, version: '0.2.0', commit: '76bd434', tunnelConnectedDevices: 3 })
    assert.deepEqual((await read()).gateway, { status: 'ok', version: '0.2.0', commit: '76bd434' })

    // Older gateway: no version in the answer.
    body = JSON.stringify({ ok: true, tunnelConnectedDevices: 0 })
    assert.deepEqual((await read()).gateway, { status: 'ok', version: null, commit: null })

    status = 503
    assert.deepEqual((await read()).gateway, { status: 'unreachable' })

    Object.assign(env, { gatewayInternalUrl: 'http://127.0.0.1:1' })
    assert.deepEqual((await read()).gateway, { status: 'unreachable' })
  })
})

describe('/v1/updates', () => {
  const app = buildApp()
  const mode = env.deploymentMode
  after(() => void Object.assign(env, { deploymentMode: mode }))

  it('does not exist on cloud, and needs a signed-in admin on self-hosted', async () => {
    Object.assign(env, { deploymentMode: 'cloud' })
    assert.equal((await app.request('/v1/updates')).status, 404)
    Object.assign(env, { deploymentMode: 'self_hosted' })
    assert.equal((await app.request('/v1/updates')).status, 401)
    const patch = { method: 'PATCH', body: '{"enabled":true}', headers: { 'content-type': 'application/json' } }
    assert.equal((await app.request('/v1/updates', patch)).status, 403) // no trusted Origin
    assert.equal((await app.request('/v1/updates', { ...patch, headers: { ...patch.headers, origin: env.adminOrigin } })).status, 401)
  })
})
