---
name: demo-pack
description: >
  Fixture SkillPack for multi-file materialization tests. Verifies skill discovery
  (SKILL.md + templates/). Use when testing managed SkillPack materialization.
---

# Demo pack

This skill exists only to validate directory-tree materialization in CheckRail's tests.

## Steps

1. Confirm `SKILL.md` is at the pack root.
2. Confirm `templates/example.md` is present.
3. Invoke via `/demo-pack` if the host tool supports slash commands.
