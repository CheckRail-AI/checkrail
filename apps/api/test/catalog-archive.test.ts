import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import {
  formatAssignmentCount,
  formatReferenceCount,
  getBundleArchiveBlockers,
  getBundleAssignments,
  getSkillPackArchiveBlockers,
  getSkillPackReferences,
  type BundleAssignmentMap,
  type SkillPackReferenceMap,
} from '../src/catalog/usage.js'

describe('catalog usage helpers', () => {
  const assignmentMap: BundleAssignmentMap = {
    byBundleId: new Map([
      [
        'b1',
        [
          {
            assignmentId: 'a1',
            bundleVersionId: 'bv1',
            bundleVersion: 2,
            targetType: 'team',
            targetId: 't1',
            teamName: 'Engineering',
            label: 'Engineering · v2',
            href: '/people/teams/t1',
          },
          {
            assignmentId: 'a2',
            bundleVersionId: 'bv2',
            bundleVersion: 1,
            targetType: 'all_members',
            targetId: null,
            teamName: null,
            label: 'All members · v1',
            href: '/assignments',
          },
        ],
      ],
    ]),
  }

  const referenceMap: SkillPackReferenceMap = {
    byPackId: new Map([
      [
        'sp1',
        [
          {
            bundleId: 'b1',
            bundleSlug: 'eng',
            bundleDisplayName: 'Engineering baseline',
            bundleVersionId: 'bv1',
            bundleVersion: 3,
            label: 'Engineering baseline · v3',
            href: '/bundles/b1',
          },
        ],
      ],
    ]),
  }

  it('getBundleAssignments returns count and items', () => {
    const { count, items } = getBundleAssignments('b1', assignmentMap)
    assert.equal(count, 2)
    assert.equal(items[0]!.teamName, 'Engineering')
  })

  it('getBundleArchiveBlockers maps to sync_assignment blockers', () => {
    const blockers = getBundleArchiveBlockers('b1', assignmentMap)
    assert.equal(blockers.length, 2)
    assert.equal(blockers[0]!.type, 'sync_assignment')
    assert.equal(blockers[0]!.assignmentId, 'a1')
  })

  it('getSkillPackReferences and blockers', () => {
    const { count } = getSkillPackReferences('sp1', referenceMap)
    assert.equal(count, 1)
    const blockers = getSkillPackArchiveBlockers('sp1', referenceMap)
    assert.equal(blockers[0]!.type, 'bundle_reference')
    assert.equal(blockers[0]!.bundleSlug, 'eng')
  })

  it('formatAssignmentCount uses human labels', () => {
    const items = assignmentMap.byBundleId.get('b1')!
    assert.equal(formatAssignmentCount(1, [items[0]!]), '1 team')
    assert.equal(formatAssignmentCount(2, items), '2 assignments')
  })

  it('formatReferenceCount', () => {
    assert.equal(formatReferenceCount(1), '1 bundle')
    assert.equal(formatReferenceCount(2), '2 bundles')
    assert.equal(formatReferenceCount(0), '')
  })
})
