import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'

const { assertGatewayProductionEnv } = await import('../src/env.js')

const strongDeviceSecret = 'd'.repeat(40)
const strongConnectorSecret = 'c'.repeat(40)

describe('gateway production secret & origin validation', () => {
  it('accepts strong distinct secrets and non-localhost ADMIN_ORIGIN in production', () => {
    assert.doesNotThrow(() =>
      assertGatewayProductionEnv({
        NODE_ENV: 'production',
        DEVICE_JWT_SECRET: strongDeviceSecret,
        CONNECTOR_HOST_SECRET: strongConnectorSecret,
        ADMIN_ORIGIN: 'https://admin.checkrail.example',
      }),
    )
  })

  it('rejects short or placeholder DEVICE_JWT_SECRET in production and self_hosted', () => {
    for (const base of [{ NODE_ENV: 'production', ADMIN_ORIGIN: 'https://admin.checkrail.example' }, { DEPLOYMENT_MODE: 'self_hosted' }]) {
      assert.throws(
        () => assertGatewayProductionEnv({ ...base, DEVICE_JWT_SECRET: 'short' }),
        /at least 32 characters/,
      )
      assert.throws(
        () =>
          assertGatewayProductionEnv({
            ...base,
            DEVICE_JWT_SECRET: 'change-me-at-least-32-random-bytes-here',
          }),
        /placeholders/,
      )
    }
  })

  it('rejects weak, placeholder, or reused CONNECTOR_HOST_SECRET', () => {
    assert.throws(
      () =>
        assertGatewayProductionEnv({
          NODE_ENV: 'production',
          DEVICE_JWT_SECRET: strongDeviceSecret,
          CONNECTOR_HOST_SECRET: 'too-short',
          ADMIN_ORIGIN: 'https://admin.checkrail.example',
        }),
      /CONNECTOR_HOST_SECRET/,
    )
    assert.throws(
      () =>
        assertGatewayProductionEnv({
          NODE_ENV: 'production',
          DEVICE_JWT_SECRET: strongDeviceSecret,
          CONNECTOR_HOST_SECRET: 'replace-with-random-32-byte-secret-value',
          ADMIN_ORIGIN: 'https://admin.checkrail.example',
        }),
      /CONNECTOR_HOST_SECRET/,
    )
    assert.throws(
      () =>
        assertGatewayProductionEnv({
          NODE_ENV: 'production',
          DEVICE_JWT_SECRET: strongDeviceSecret,
          CONNECTOR_HOST_SECRET: 'dev-connector-host-secret-000000000000',
          ADMIN_ORIGIN: 'https://admin.checkrail.example',
        }),
      /CONNECTOR_HOST_SECRET/,
    )
    assert.throws(
      () =>
        assertGatewayProductionEnv({
          NODE_ENV: 'production',
          DEVICE_JWT_SECRET: strongDeviceSecret,
          CONNECTOR_HOST_SECRET: strongDeviceSecret,
          ADMIN_ORIGIN: 'https://admin.checkrail.example',
        }),
      /distinct/,
    )
  })

  it('refuses missing or localhost ADMIN_ORIGIN in production', () => {
    assert.throws(
      () =>
        assertGatewayProductionEnv({
          NODE_ENV: 'production',
          DEVICE_JWT_SECRET: strongDeviceSecret,
        }),
      /ADMIN_ORIGIN/,
    )
    for (const bad of ['http://localhost:3000', 'https://localhost', 'http://127.0.0.1:3000']) {
      assert.throws(
        () =>
          assertGatewayProductionEnv({
            NODE_ENV: 'production',
            DEVICE_JWT_SECRET: strongDeviceSecret,
            ADMIN_ORIGIN: bad,
          }),
        /ADMIN_ORIGIN/,
        bad,
      )
    }
  })

  it('fails gateway module boot in NODE_ENV=production on weak secret', () => {
    const res = spawnSync(
      process.execPath,
      ['--import', 'tsx', '-e', "await import('./src/env.ts')"],
      {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused',
          DEVICE_JWT_SECRET: 'change-me-at-least-32-random-bytes-here',
          ADMIN_ORIGIN: 'https://admin.checkrail.example',
        },
        encoding: 'utf8',
      },
    )
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /DEVICE_JWT_SECRET/)
  })
})
