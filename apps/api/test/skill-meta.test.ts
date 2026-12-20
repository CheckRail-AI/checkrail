import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import {
  detectSkillMentions,
  parseSkillMeta,
  resolveDependencies,
  skillMetaWarnings,
} from '../src/skill-pack-ingest/skill-meta.js'

describe('skill meta (task 19)', () => {
  it('parses frontmatter name and detects "Skill tool with" mentions', () => {
    const meta = parseSkillMeta(
      `---
name: grill-me
description: A relentless interview.
disable-model-invocation: true
---

Call the Skill tool with "grilling".
`,
      'mattpocock-skills',
    )
    assert.equal(meta.skillName, 'grill-me')
    assert.equal(meta.description, 'A relentless interview.')
    assert.deepEqual(meta.mentions, ['grilling'])
  })

  it('falls back to the source folder name without frontmatter', () => {
    const meta = parseSkillMeta('# just a skill', 'demo-pack')
    assert.equal(meta.skillName, 'demo-pack')
    assert.deepEqual(meta.mentions, [])
  })

  it('detects inline-code slash mentions, multi-skill calls, and ignores bare paths', () => {
    const body = [
      'Run a `/grilling` session first.',
      'Then call the Skill tool twice, for "tdd" and "domain-modeling".',
      'Call the Skill tool with `writing-for-agents` for the style guide.',
      'Put the output in /assets and read /settings — those are paths.',
      'Never call yourself: Call the Skill tool with "self".',
    ].join('\n')
    assert.deepEqual(detectSkillMentions(body, 'self'), [
      'domain-modeling',
      'grilling',
      'tdd',
      'writing-for-agents',
    ])
  })

  it('stores only resolvable mentions and warns on the rest and on slug mismatch', () => {
    const { dependencies, unresolved } = resolveDependencies(
      ['grilling', 'pre-commit'],
      ['grilling', 'tdd'],
    )
    assert.deepEqual(dependencies, ['grilling'])
    assert.deepEqual(unresolved, ['pre-commit'])
    const warnings = skillMetaWarnings({ skillName: 'grill-me' }, 'mattpocock-skills', unresolved)
    assert.equal(warnings.length, 2)
    assert.match(warnings[0]!, /differs from pack slug/)
    assert.match(warnings[1]!, /"pre-commit"/)
    assert.deepEqual(skillMetaWarnings({ skillName: 'grill-me' }, 'grill-me', []), [])
  })
})
