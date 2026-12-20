import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  chooseRepresentative,
  planDependencyReviews,
  type DependencyCandidate,
} from '../src/catalog/skill-pack-review.js'
import { dependencyFindings } from '../src/review/risk-report.js'

function cand(
  name: string,
  status: DependencyCandidate['status'],
  dependencies: string[] = [],
): DependencyCandidate {
  return {
    name,
    packId: `pack_${name}`,
    slug: name,
    versionId: `v_${name}`,
    version: 1,
    status,
    pendingReviewId: status === 'pending_security' ? `rr_${name}` : null,
    dependencies,
  }
}

describe('dependency review planning (task 19)', () => {
  it('prefers published, then approved, pending, draft — latest within a status', () => {
    const rep = chooseRepresentative([
      { version: 3, status: 'draft' },
      { version: 1, status: 'published' },
      { version: 2, status: 'published' },
    ])
    assert.deepEqual(rep, { version: 2, status: 'published' })
    assert.equal(chooseRepresentative([{ version: 1, status: 'rejected' }])?.status, 'rejected')
    assert.equal(chooseRepresentative([]), null)
  })

  it('splits the transitive closure into to-review / covered / pending / missing, cycle-safe', () => {
    const catalog = new Map<string, DependencyCandidate>([
      ['grilling', cand('grilling', 'draft', ['writing-for-agents', 'grill-me'])],
      ['writing-for-agents', cand('writing-for-agents', 'published', ['never-walked'])],
      ['tdd', cand('tdd', 'pending_security')],
      ['grill-me', cand('grill-me', 'rejected', ['grilling'])],
    ])
    const plan = planDependencyReviews(['grilling', 'tdd', 'ghost'], (n) => catalog.get(n) ?? null)
    assert.deepEqual(plan.toReview.map((c) => c.name), ['grilling', 'grill-me'])
    assert.deepEqual(plan.covered.map((c) => c.name), ['writing-for-agents'])
    assert.deepEqual(plan.pendingElsewhere.map((c) => c.name), ['tdd'])
    assert.deepEqual(plan.missing, ['ghost'])
  })

  it('dedupes slug and skill name that resolve to the same version', () => {
    const shared = cand('grilling', 'draft')
    const plan = planDependencyReviews(['grilling', 'mattpocock-grilling'], (n) =>
      n === 'grilling' || n === 'mattpocock-grilling' ? { ...shared, name: n } : null,
    )
    assert.equal(plan.toReview.length, 1)
  })

  it('risk findings lift the child severity and flag missing dependencies high', () => {
    const findings = dependencyFindings([
      { name: 'grilling', slug: 'grilling', version: 1, state: 'reviewed_together', severity: 'high' },
      { name: 'tdd', slug: 'tdd', version: 2, state: 'published' },
      { name: 'ghost', slug: null, version: null, state: 'missing' },
    ])
    assert.deepEqual(
      findings.map((f) => [f.code, f.severity]),
      [
        ['dependency.missing', 'high'],
        ['dependency.reviewed_together', 'high'],
        ['dependency.published', 'info'],
      ],
    )
  })

  it('a cycle back to the submitter is not a missing dependency (self names are pre-seen)', () => {
    const catalog = new Map<string, DependencyCandidate>([
      ['b', cand('b', 'draft', ['a'])],
    ])
    // Pack a (slug 'a', skillName 'alpha') is the submitter; its only version is excluded from lookup.
    const plan = planDependencyReviews(['b', 'a'], (n) => catalog.get(n) ?? null, ['a', 'alpha'])
    assert.deepEqual(plan.toReview.map((c) => c.name), ['b'])
    assert.deepEqual(plan.missing, [])
  })

  it('distinguishes an unreviewed catalog draft from a missing pack and keeps untracked mentions visible', () => {
    const findings = dependencyFindings([
      { name: 'grilling', slug: 'grilling', version: 1, state: 'unreviewed' },
      { name: 'tdd', slug: null, version: null, state: 'untracked_mention' },
    ])
    assert.deepEqual(
      findings.map((f) => [f.code, f.severity]),
      [
        ['dependency.unreviewed', 'high'],
        ['dependency.untracked_mention', 'info'],
      ],
    )
    assert.match(findings[0]!.title, /in the catalog but not part of this review/)
  })
})
