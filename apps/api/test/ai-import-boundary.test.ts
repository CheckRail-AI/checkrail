import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const apiRoot = fileURLToPath(new URL('..', import.meta.url))
const srcRoot = join(apiRoot, 'src')
// ADR-0030: no generative provider SDK anywhere, and TypeSafe is reached from one file only.
const typesafeFile = join(srcRoot, 'lib', 'ai', 'providers', 'typesafe.ts')

const FORBIDDEN = [
  /from\s+['"]ai['"]/,
  /from\s+['"]ai\//,
  /from\s+['"]@ai-sdk\//,
  /require\(['"]ai['"]\)/,
  /require\(['"]@ai-sdk\//,
  /from\s+['"](openai|@anthropic-ai\/sdk|@google\/genai)['"]/,
]

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      if (name === 'generated' || name === 'node_modules') continue
      walk(full, out)
    } else if (name.endsWith('.ts') || name.endsWith('.js')) {
      out.push(full)
    }
  }
  return out
}

describe('ai import boundary', () => {
  it('imports no generative provider SDK anywhere in src', () => {
    const offenders = walk(srcRoot).filter((file) => FORBIDDEN.some((re) => re.test(readFileSync(file, 'utf8'))))
    assert.deepEqual(offenders.map((f) => relative(apiRoot, f)), [])
  })

  it('calls TypeSafe only from lib/ai/providers/typesafe.ts', () => {
    const offenders = walk(srcRoot).filter((file) => file !== typesafeFile && readFileSync(file, 'utf8').includes('api.typesafe.ai'))
    assert.deepEqual(offenders.map((f) => relative(apiRoot, f)), [])
  })

  it('apps/api depends on no generative provider package', () => {
    const pkg = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
    assert.deepEqual(deps.filter((d) => d === 'ai' || d.startsWith('@ai-sdk/') || d === 'openai' || d === '@anthropic-ai/sdk' || d === '@google/genai'), [])
  })
})
