#!/usr/bin/env tsx
/**
 * Validate an checkrail/v1 Bundle manifest.
 *
 *   validate-manifest <manifest.yaml|json> [--registry <registry.json>]
 *
 * --registry points at a JSON file mapping SkillPack catalog state:
 *
 *   { "pr-review": { "3": "published", "4": "draft" } }
 *
 * Without --registry, skillPackRefs are validated structurally only.
 */
import { readFile } from "node:fs/promises";
import process from "node:process";
import {
  validateBundle,
  type SkillPackResolver,
  type SkillPackVersionStatus,
} from "../src/index.js";

function usage(): never {
  console.error("usage: validate-manifest <manifest.yaml|json> [--registry <registry.json>]");
  process.exit(2);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let manifestPath: string | undefined;
  let registryPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--registry") {
      registryPath = args[++i];
      if (!registryPath) usage();
    } else if (!manifestPath) {
      manifestPath = args[i];
    } else {
      usage();
    }
  }
  if (!manifestPath) usage();

  let resolver: SkillPackResolver | undefined;
  if (registryPath) {
    const registry = JSON.parse(await readFile(registryPath, "utf8")) as Record<
      string,
      Record<string, SkillPackVersionStatus>
    >;
    resolver = (skillPackId, version) => registry[skillPackId]?.[String(version)] ?? null;
  }

  const source = await readFile(manifestPath, "utf8");
  const result = await validateBundle(source, { skillPackResolver: resolver });

  if (result.valid) {
    const name = result.manifest?.metadata.name ?? "<unknown>";
    console.log(`OK  ${manifestPath} (bundle "${name}")`);
    if (!resolver && (result.manifest?.spec.skillPackRefs?.length ?? 0) > 0) {
      console.log("    note: skillPackRefs not resolved against a catalog (pass --registry)");
    }
    return;
  }

  console.error(`FAIL  ${manifestPath}`);
  for (const issue of result.issues) {
    console.error(`  [${issue.code}] ${issue.path}: ${issue.message}`);
  }
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
