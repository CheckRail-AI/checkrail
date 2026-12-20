import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { memberEntitledToSkillPackVersion } from '../src/sync/member-sync.js'
import { buildSkillPackDownloadUrl } from '../src/sync/skill-packs.js'

describe('memberEntitledToSkillPackVersion', () => {
  it('allows download when manifest references pack slug + version', () => {
    const entitled = memberEntitledToSkillPackVersion(
      {
        apiVersion: 'checkrail/v1',
        kind: 'Bundle',
        metadata: { name: 'eng' },
        spec: {
          clientTargets: ['cursor'],
          skillPackRefs: [{ skillPackId: 'demo-pack', version: 1 }],
        },
      },
      { id: 'sp_1', slug: 'demo-pack' },
      1,
    )
    assert.equal(entitled, true)
  })

  it('denies download when version not assigned', () => {
    const entitled = memberEntitledToSkillPackVersion(
      {
        apiVersion: 'checkrail/v1',
        kind: 'Bundle',
        metadata: { name: 'eng' },
        spec: {
          clientTargets: ['cursor'],
          skillPackRefs: [{ skillPackId: 'demo-pack', version: 1 }],
        },
      },
      { id: 'sp_1', slug: 'demo-pack' },
      2,
    )
    assert.equal(entitled, false)
  })
})

describe('buildSkillPackDownloadUrl', () => {
  it('builds URL from configured base origin, preserves non-default ports, and encodes versionId', () => {
    assert.equal(
      buildSkillPackDownloadUrl('ver_123', 'https://api.checkrail.ai/ignored/path?foo=bar'),
      'https://api.checkrail.ai/v1/skill-pack-versions/ver_123/download',
    )
    assert.equal(
      buildSkillPackDownloadUrl('ver_123', 'https://api.checkrail.ai:8443'),
      'https://api.checkrail.ai:8443/v1/skill-pack-versions/ver_123/download',
    )
    assert.equal(
      buildSkillPackDownloadUrl('../escape', 'https://api.checkrail.ai'),
      'https://api.checkrail.ai/v1/skill-pack-versions/..%2Fescape/download',
    )
  })
})
