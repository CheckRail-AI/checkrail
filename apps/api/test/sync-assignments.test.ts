import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { mergeBundleManifests } from '@checkrail-ai/manifest-schema'
import { mergeAssignedBundles, resolveAssignedBundles } from '../src/sync/resolve.js'

describe('sync assignment resolution', () => {
  it('maps published versions in assignment order', () => {
    const assignments = [
      {
        id: 'a1',
        organizationId: 'org',
        bundleVersionId: 'bv1',
        targetType: 'team' as const,
        targetId: 't1',
        priority: 5,
        createdAt: new Date(),
      },
    ]
    const versions = [
      {
        id: 'bv1',
        bundleId: 'b1',
        version: 2,
        manifest: {
          apiVersion: 'checkrail/v1',
          kind: 'Bundle',
          metadata: { name: 'eng' },
          spec: {
            clientTargets: ['cursor'],
            mcpServers: [{ id: 'github', transport: 'stdio' }],
          },
        },
        bundle: { slug: 'eng-baseline' },
      },
    ]
    const bundles = resolveAssignedBundles(assignments, versions, { enabled: new Map(), disabled: new Set() })
    assert.equal(bundles.length, 1)
    assert.equal(bundles[0]!.slug, 'eng-baseline')
    assert.equal(bundles[0]!.priority, 5)
  })

  it('skips assignments whose version is not published', () => {
    const bundles = resolveAssignedBundles(
      [
        {
          id: 'a1',
          organizationId: 'org',
          bundleVersionId: 'missing',
          targetType: 'all_members',
          targetId: null,
          priority: 0,
          createdAt: new Date(),
        },
      ],
      [],
      { enabled: new Map(), disabled: new Set() },
    )
    assert.equal(bundles.length, 0)
  })

  it('throws on a stored manifest with the pre-ADR-0017 schema id', () => {
    assert.throws(
      () =>
        resolveAssignedBundles(
          [
            {
              id: 'a1',
              organizationId: 'org',
              bundleVersionId: 'bv-old',
              targetType: 'all_members',
              targetId: null,
              priority: 0,
              createdAt: new Date(),
            },
          ],
          [
            {
              id: 'bv-old',
              bundleId: 'b1',
              version: 1,
              manifest: { apiVersion: 'ai-gov/v1', kind: 'Bundle', metadata: { name: 'eng' }, spec: {} },
              bundle: { slug: 'eng-baseline' },
            },
          ],
          { enabled: new Map(), disabled: new Set() },
        ),
      (err: Error) =>
        err.name === 'UnsupportedManifestVersionError' &&
        err.message.includes('bundleVersion bv-old') &&
        err.message.includes('reset dev data'),
    )
  })

  it('merges bundles by priority for mcpServer conflicts', () => {
    const { manifest } = mergeAssignedBundles([
      {
        bundleId: 'b1',
        slug: 'low',
        bundleVersionId: 'bv1',
        version: 1,
        priority: 1,
        manifest: {
          apiVersion: 'checkrail/v1',
          kind: 'Bundle',
          metadata: { name: 'low' },
          spec: {
            clientTargets: ['cursor'],
            mcpServers: [{ id: 'github', transport: 'stdio', command: 'low' }],
          },
        },
      },
      {
        bundleId: 'b2',
        slug: 'high',
        bundleVersionId: 'bv2',
        version: 1,
        priority: 10,
        manifest: {
          apiVersion: 'checkrail/v1',
          kind: 'Bundle',
          metadata: { name: 'high' },
          spec: {
            clientTargets: ['cursor'],
            mcpServers: [{ id: 'github', transport: 'stdio', command: 'high' }],
          },
        },
      },
    ])
    assert.equal(manifest.spec.mcpServers?.[0]?.command, 'high')
  })
})

describe('mergeBundleManifests', () => {
  it('returns empty manifest for no assignments', () => {
    const { manifest } = mergeBundleManifests([])
    assert.deepEqual(manifest.spec.clientTargets, [])
  })
})
