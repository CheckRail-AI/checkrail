import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { it } from 'node:test'

const gatewayRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

// env.ts reads process.env once at import, so each case runs in a fresh process.
function envFieldFor(field: 'gatewayUrl' | 'mcpOauthIssuer', overrides: Record<string, string>): string {
  const code = `
    const { env } = await import('./src/env.ts')
    process.stdout.write(String(env.${field}))
  `
  return execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: gatewayRoot,
    env: {
      ...process.env,
      ...overrides,
      DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://x:x@localhost:5432/x',
      DEVICE_JWT_SECRET: 'test-device-secret-test-device-secret',
    },
    encoding: 'utf8',
  })
}

it('GATEWAY_URL is normalised like the API: keeps a self-hosted https port, strips :443 and container ports', () => {
  assert.equal(envFieldFor('gatewayUrl', { GATEWAY_URL: 'https://gw.example:8443' }), 'https://gw.example:8443')
  assert.equal(envFieldFor('gatewayUrl', { GATEWAY_URL: 'https://gw.example:443' }), 'https://gw.example')
  assert.equal(envFieldFor('gatewayUrl', { GATEWAY_URL: 'https://gw.example:3002' }), 'https://gw.example')
  assert.equal(envFieldFor('gatewayUrl', { GATEWAY_URL: 'http://localhost:3002' }), 'http://localhost:3002')
  assert.equal(
    envFieldFor('mcpOauthIssuer', { MCP_OAUTH_ISSUER: 'https://api.example/oauth/mcp///' }),
    'https://api.example/oauth/mcp',
  )
})
