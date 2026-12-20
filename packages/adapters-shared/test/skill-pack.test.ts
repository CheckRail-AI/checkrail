import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  listInstalledSkillPacks,
  materializeSkillPackWritePlan,
  nativePaths,
  type ExtractedSkillPack,
} from "../src/index.js";
import { DEMO_PACK_ROOT, loadSkillPackDir } from "./helpers.js";

test("listInstalledSkillPacks maps slugs to paths", () => {
  const paths = {
    ...nativePaths("cursor", "macos"),
    installedSkillSlugs: ["demo-pack", "pr-review"],
  };
  const installed = listInstalledSkillPacks(paths);
  assert.equal(installed.length, 2);
  assert.equal(installed[0].slug, "demo-pack");
  assert.ok(installed[0].path.endsWith(join(".cursor", "skills", "demo-pack")));
});

test("materializeSkillPackWritePlan emits demo-pack tree", async () => {
  const files = await loadSkillPackDir(DEMO_PACK_ROOT);
  const pack: ExtractedSkillPack = {
    slug: "demo-pack",
    skillPackId: "demo-pack",
    version: 1,
    files,
  };
  const paths = nativePaths("cursor", "macos");
  const plan = materializeSkillPackWritePlan(paths, pack, {
    proxyMode: "cloud_gateway",
    orgSlug: "acme",
  });

  assert.ok(plan.files.some((f) => f.path.endsWith("SKILL.md")));
  // Plans use the host separator (nativePaths does too), so build the expected
  // fragments the same way rather than hardcoding "/".
  assert.ok(plan.files.some((f) => f.path.includes(join("templates", "example.md"))));
  assert.ok(plan.files.some((f) => f.path.includes(join("scripts", "noop.sh"))));
  assert.equal(plan.files.every((f) => f.strategy === "replace"), true);
});

test("materializeSkillPackWritePlan rejects traversal, absolute, drive-letter, and control-char paths", () => {
  const paths = nativePaths("cursor", "macos");
  const ctx = { proxyMode: "cloud_gateway" as const, orgSlug: "acme" };

  for (const badSlug of ["", ".", "..", "../escape", "a/b", "a\\b", "C:evil", "bad\0slug", "bad\nslug", "trail."]) {
    assert.throws(
      () =>
        materializeSkillPackWritePlan(
          paths,
          { slug: badSlug, skillPackId: "id", version: 1, files: { "SKILL.md": "ok" } },
          ctx,
        ),
      /Unsafe skill pack slug/,
      `expected slug ${JSON.stringify(badSlug)} to throw`,
    );
  }

  for (const badFile of [
    "",
    "../outside.txt",
    "a/../../outside.txt",
    "..\\outside.txt",
    "/etc/passwd",
    "\\Windows\\System32\\x",
    "C:\\evil.txt",
    "C:evil.txt",
    "sub/file\0.md",
    "sub/file\n.md",
    "./SKILL.md",
    "sub/",
    "sub//SKILL.md",
  ]) {
    assert.throws(
      () =>
        materializeSkillPackWritePlan(
          paths,
          { slug: "safe-pack", skillPackId: "id", version: 1, files: { [badFile]: "x" } },
          ctx,
        ),
      /Unsafe skill pack file path|escapes destination root/,
      `expected file path ${JSON.stringify(badFile)} to throw`,
    );
  }
});
