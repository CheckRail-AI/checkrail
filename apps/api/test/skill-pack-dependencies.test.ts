import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { listRepoSkills, planDependencyClosure } from '../src/skill-pack-ingest/dependencies.js'

describe('skill pack dependency closure (task 19)', () => {
  it('lists repo skills by frontmatter name and folder name, with mentions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-deps-'))
    try {
      await mkdir(join(dir, 'skills/productivity/grill-me'), { recursive: true })
      await mkdir(join(dir, 'skills/productivity/grilling'), { recursive: true })
      await mkdir(join(dir, 'skills/misc/odd-folder'), { recursive: true })
      await writeFile(
        join(dir, 'skills/productivity/grill-me/SKILL.md'),
        '---\nname: grill-me\n---\nCall the Skill tool with "grilling".\n',
      )
      await writeFile(join(dir, 'skills/productivity/grilling/SKILL.md'), '# grilling\n')
      await writeFile(join(dir, 'skills/misc/odd-folder/SKILL.md'), '---\nname: tidy\n---\nx')
      const repo = await listRepoSkills(dir)
      assert.deepEqual(repo.get('grill-me')?.mentions, ['grilling'])
      assert.equal(repo.get('grilling')?.name, 'grilling')
      assert.equal(repo.get('tidy')?.dir, repo.get('odd-folder')?.dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('plans transitive imports deps-first, skips catalog-provided names, reports unresolved, survives cycles', () => {
    const repo = new Map([
      ['a', { mentions: ['b', 'c', 'ghost'] }],
      ['b', { mentions: ['c', 'a'] }],
      ['c', { mentions: [] }],
      ['in-catalog', { mentions: ['never-visited'] }],
    ])
    const plan = planDependencyClosure(['a', 'in-catalog'], repo, new Set(['in-catalog']))
    assert.deepEqual(plan.toImport, ['c', 'b', 'a'])
    assert.deepEqual(plan.unresolved, ['ghost'])
  })

  it('resolves duplicates deterministically: sorted walk, frontmatter name beats a folder alias', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-deps-'))
    try {
      // Folder "grilling" without a frontmatter name vs. folder "zz-real" declaring name: grilling.
      await mkdir(join(dir, 'grilling'), { recursive: true })
      await mkdir(join(dir, 'zz-real'), { recursive: true })
      await mkdir(join(dir, 'deprecated/tdd'), { recursive: true })
      await mkdir(join(dir, 'skills/tdd'), { recursive: true })
      await writeFile(join(dir, 'grilling/SKILL.md'), '---\nname: old-grilling\n---\nold')
      await writeFile(join(dir, 'zz-real/SKILL.md'), '---\nname: grilling\n---\nreal')
      await writeFile(join(dir, 'deprecated/tdd/SKILL.md'), '---\nname: tdd\n---\ndeprecated copy')
      await writeFile(join(dir, 'skills/tdd/SKILL.md'), '---\nname: tdd\n---\ncurrent copy')
      const repo = await listRepoSkills(dir)
      assert.equal(repo.get('grilling')?.dir, join(dir, 'zz-real'))
      assert.equal(repo.get('old-grilling')?.dir, join(dir, 'grilling'))
      // "deprecated" sorts before "skills": first hit wins, and it is the same on every filesystem.
      assert.equal(repo.get('tdd')?.dir, join(dir, 'deprecated/tdd'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
