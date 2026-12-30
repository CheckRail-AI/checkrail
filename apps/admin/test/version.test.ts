import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { debugInfo, parseConsoleVersion, versionsDiffer, type InstallVersions } from '../src/lib/version'

const v = (version: string | null, commit: string | null = null) => ({ version, commit })
const install = (gateway: InstallVersions['gateway']): InstallVersions => ({ api: v('0.2.0'), gateway, deploymentMode: 'self_hosted' })

test('parses the version meta tag with and without a commit', () => {
  assert.deepEqual(parseConsoleVersion('0.2.0 76bd434'), v('0.2.0', '76bd434'))
  assert.deepEqual(parseConsoleVersion('0.2.0 '), v('0.2.0'))
  assert.deepEqual(parseConsoleVersion(''), v(null))
})

test('flags a different release, not a different commit or an absent gateway', () => {
  assert.equal(versionsDiffer(v('0.2.0', 'aaaaaaa'), install({ status: 'ok', ...v('0.2.0', 'bbbbbbb') })), false)
  assert.equal(versionsDiffer(v('0.2.0'), install({ status: 'not_configured' })), false)
  assert.equal(versionsDiffer(v('0.2.0'), install({ status: 'ok', ...v('0.1.2') })), true)
  // A gateway from before it reported a version is an older release.
  assert.equal(versionsDiffer(v('0.2.0'), install({ status: 'ok', ...v(null) })), true)
})

test('debug info still copies when the API did not answer', () => {
  const text = debugInfo({ web: v('0.2.0', '76bd434'), install: null, organization: 'acme', userAgent: 'UA' })
  assert.match(text, /^CheckRail console: 0\.2\.0 \(76bd434\)\nAPI: did not answer\n/)
  assert.match(text, /Organization ID: acme\nBrowser: UA$/)
})
