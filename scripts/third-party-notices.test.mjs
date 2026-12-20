import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LICENSE_FILE, npmClosure } from './third-party-notices.mjs'

test('closure follows production edges the way node resolves them', () => {
  const lock = {
    'apps/web': { dependencies: { a: '1', '@x/lib': '*' }, devDependencies: { dev: '1' } },
    'node_modules/@x/lib': { link: true, resolved: 'packages/lib' },
    'packages/lib': { dependencies: { b: '1' } },
    'node_modules/a': { dependencies: { b: '2' }, optionalDependencies: { opt: '1' } },
    'node_modules/a/node_modules/b': { version: '2.0.0' }, // nested copy wins for a
    'node_modules/b': { version: '1.0.0', peerDependencies: { peer: '1', maybe: '1' }, peerDependenciesMeta: { maybe: { optional: true } } },
    'node_modules/opt': {},
    'node_modules/peer': {},
    'node_modules/maybe': {},
    'node_modules/dev': {},
  }
  assert.deepEqual(npmClosure(lock, ['apps/web']), [
    'node_modules/a',
    'node_modules/a/node_modules/b',
    'node_modules/b',
    'node_modules/opt',
    'node_modules/peer',
  ])
})

test('reads license and notice files, not code named like them', () => {
  for (const f of ['LICENSE', 'license.md', 'LICENSE-MIT', 'LICENSE-APACHE-2.0', 'COPYING.txt', 'UNLICENSE', 'NOTICE']) {
    assert.ok(LICENSE_FILE.test(f), f)
  }
  for (const f of ['license.js', 'license.json', 'notice.d.ts', 'licenses.mjs', 'README.md']) {
    assert.ok(!LICENSE_FILE.test(f), f)
  }
})
