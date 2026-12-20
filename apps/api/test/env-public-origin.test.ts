import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { it } from 'node:test'

const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

// env.ts reads process.env once at import, so each case runs in a fresh process.
function downloadUrlFor(betterAuthUrl: string): string {
  const code = `
    const { env } = await import('./src/env.ts')
    const { buildSkillPackDownloadUrl } = await import('./src/sync/skill-packs.ts')
    process.stdout.write(JSON.stringify([env.betterAuthUrl, buildSkillPackDownloadUrl('ver_1')]))
  `
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: apiRoot,
    env: {
      ...process.env,
      BETTER_AUTH_URL: betterAuthUrl,
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      DEVICE_JWT_SECRET: 'test-device-secret-test-device-secret',
    },
    encoding: 'utf8',
  })
  const [origin, url] = JSON.parse(out) as [string, string]
  assert.equal(url, `${origin}/v1/skill-pack-versions/ver_1/download`)
  return origin
}

it('BETTER_AUTH_URL keeps a self-hosted https port, strips :443 and Coolify container ports', () => {
  assert.equal(downloadUrlFor('https://checkrail.example:8443'), 'https://checkrail.example:8443')
  assert.equal(downloadUrlFor('https://checkrail.example:443'), 'https://checkrail.example')
  assert.equal(downloadUrlFor('https://api.checkrail.example:3001'), 'https://api.checkrail.example')
  assert.equal(downloadUrlFor('http://localhost:3001'), 'http://localhost:3001')
})

it('DEPLOYMENT_MODE rejects typos at startup and accepts cloud or self_hosted', () => {
  const runWithMode = (mode: string, extra: Record<string, string> = {}) =>
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "const { env } = await import('./src/env.ts'); process.stdout.write(env.deploymentMode)"], {
      cwd: apiRoot,
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://mcpe:mcpe@localhost:5433/mcpe',
        BETTER_AUTH_SECRET: '9f8e7d6c5b4a392817263544536271809f8e7d6c5b4a3928',
        DEVICE_JWT_SECRET: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7081',
        DEPLOYMENT_MODE: mode,
        ...extra,
      },
      encoding: 'utf8',
    })

  assert.equal(runWithMode('cloud'), 'cloud')
  assert.equal(runWithMode('self_hosted', { CHECKRAIL_ORG_SLUG: 'acme' }), 'self_hosted')
  assert.throws(() => runWithMode('self-hosted'), /DEPLOYMENT_MODE must be "cloud" or "self_hosted"/)
  assert.throws(() => runWithMode('staging'), /DEPLOYMENT_MODE must be "cloud" or "self_hosted"/)
})
