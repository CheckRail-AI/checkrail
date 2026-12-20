import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mergeBundleManifests, type BundleManifest } from "../src/index.js";

function manifest(
  name: string,
  mcpServers: BundleManifest["spec"]["mcpServers"] = [],
  skillPackRefs: BundleManifest["spec"]["skillPackRefs"] = [],
): BundleManifest {
  return {
    apiVersion: "checkrail/v1",
    kind: "Bundle",
    metadata: { name },
    spec: { clientTargets: ["cursor"], mcpServers, skillPackRefs },
  };
}

test("empty assignments produce empty merged manifest", () => {
  const { manifest: merged, warnings } = mergeBundleManifests([]);
  assert.equal(merged.spec.mcpServers?.length, 0);
  assert.equal(warnings.length, 0);
});

test("higher priority wins on duplicate mcpServer id", () => {
  const { manifest: merged, warnings } = mergeBundleManifests([
    {
      priority: 1,
      manifest: manifest("low", [{ id: "github", transport: "stdio", command: "low" }]),
    },
    {
      priority: 10,
      manifest: manifest("high", [{ id: "github", transport: "stdio", command: "high" }]),
    },
  ]);
  assert.equal(merged.spec.mcpServers?.[0]?.command, "high");
  assert.ok(warnings.some((w) => w.includes("github")));
});

test("unions skillPackRefs with priority on version conflict", () => {
  const { manifest: merged, warnings } = mergeBundleManifests([
    {
      priority: 5,
      manifest: manifest("a", [], [{ skillPackId: "pr-review", version: 1 }]),
    },
    {
      priority: 10,
      manifest: manifest("b", [], [{ skillPackId: "pr-review", version: 3 }]),
    },
  ]);
  assert.equal(merged.spec.skillPackRefs?.[0]?.version, 3);
  assert.ok(warnings.some((w) => w.includes("pr-review")));
});

test("merges clientTargets from all assignments", () => {
  const { manifest: merged } = mergeBundleManifests([
    {
      priority: 1,
      manifest: {
        ...manifest("a"),
        spec: { clientTargets: ["cursor"], mcpServers: [] },
      },
    },
    {
      priority: 1,
      manifest: {
        ...manifest("b"),
        spec: { clientTargets: ["claude-code", "gemini-cli"], mcpServers: [] },
      },
    },
  ]);
  assert.deepEqual(
    new Set(merged.spec.clientTargets),
    new Set(["cursor", "claude-code", "gemini-cli"]),
  );
});

test("multi-bundle merge stamps inherited clientTargets so bundles never cross-deploy", () => {
  const bundleA: BundleManifest = {
    apiVersion: "checkrail/v1",
    kind: "Bundle",
    metadata: { name: "cursor-only" },
    spec: {
      clientTargets: ["cursor"],
      mcpServers: [{ id: "cursor-mcp", transport: "http", url: "https://cursor.example/mcp" }],
      skillPackRefs: [{ skillPackId: "cursor-pack", version: 1 }],
    },
  };
  const bundleB: BundleManifest = {
    apiVersion: "checkrail/v1",
    kind: "Bundle",
    metadata: { name: "claude-only" },
    spec: {
      clientTargets: ["claude-code"],
      mcpServers: [
        { id: "claude-mcp", transport: "http", url: "https://claude.example/mcp" },
        {
          id: "explicit-codex-mcp",
          transport: "http",
          url: "https://codex.example/mcp",
          clientTargets: ["codex"],
        },
      ],
      skillPackRefs: [
        { skillPackId: "claude-pack", version: 2 },
        { skillPackId: "explicit-vscode-pack", version: 1, clientTargets: ["vscode"] },
      ],
    },
  };

  const { manifest: merged } = mergeBundleManifests([
    { priority: 10, manifest: bundleA },
    { priority: 5, manifest: bundleB },
  ]);

  assert.deepEqual(new Set(merged.spec.clientTargets), new Set(["cursor", "claude-code"]));

  const byServerId = new Map(merged.spec.mcpServers?.map((s) => [s.id, s]));
  assert.deepEqual(byServerId.get("cursor-mcp")?.clientTargets, ["cursor"]);
  assert.deepEqual(byServerId.get("claude-mcp")?.clientTargets, ["claude-code"]);
  assert.deepEqual(byServerId.get("explicit-codex-mcp")?.clientTargets, ["codex"]);

  const byPackId = new Map(merged.spec.skillPackRefs?.map((r) => [r.skillPackId, r]));
  assert.deepEqual(byPackId.get("cursor-pack")?.clientTargets, ["cursor"]);
  assert.deepEqual(byPackId.get("claude-pack")?.clientTargets, ["claude-code"]);
  assert.deepEqual(byPackId.get("explicit-vscode-pack")?.clientTargets, ["vscode"]);

  // Input manifests were not mutated.
  assert.equal(bundleA.spec.mcpServers?.[0]?.clientTargets, undefined);
  assert.equal(bundleA.spec.skillPackRefs?.[0]?.clientTargets, undefined);
});
