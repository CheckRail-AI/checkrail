import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const apiRoot = fileURLToPath(new URL('..', import.meta.url))
// Code that produces or handles AI output. None of it may decide a review.
const AI_ROOTS = [join(apiRoot, 'src', 'review'), join(apiRoot, 'src', 'lib', 'ai')]

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (name.endsWith('.ts')) out.push(full)
  }
  return out
}

describe('review / AI authority boundary (task 16)', () => {
  it('AI and review-assistant code never writes review status or decision fields', () => {
    const offenders: string[] = []
    for (const file of AI_ROOTS.flatMap((root) => walk(root))) {
      const text = readFileSync(file, 'utf8')
      const writesStatus = /data:\s*\{[^}]*\b(status|decidedByMemberId|decidedAt|decisionNote)\b/.test(text)
      const touchesArtifactStatus = /(bundleVersion|skillPackVersion)\.(update|updateMany|upsert)\(/.test(text)
      if (writesStatus || touchesArtifactStatus) offenders.push(relative(apiRoot, file))
    }
    assert.deepEqual(offenders, [], `status writes outside the human decision path: ${offenders.join(', ')}`)
  })
})
