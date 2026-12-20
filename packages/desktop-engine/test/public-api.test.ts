import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BundleManifest } from "@checkrail-ai/manifest-schema";
import { flattenClientTargetInventory } from "@checkrail-ai/inventory-schema";
import { applyDesktop, scanDesktop } from "../src/index.js";

test("public apply and scan APIs round-trip all existing Client Targets", async () => {
  const home = await mkdtemp(join(tmpdir(), "desktop-engine-"));
  const manifest: BundleManifest = {
    apiVersion: "checkrail/v1",
    kind: "Bundle",
    metadata: { name: "engineering" },
    spec: {
      clientTargets: ["cursor", "claude-code", "gemini-cli", "antigravity"],
      mcpServers: [
        {
          id: "github",
          transport: "http",
          url: "https://example.com/mcp",
          auth: { type: "none" },
        },
      ],
    },
  };

  try {
    const applied = await applyDesktop({
      orgSlug: "acme",
      os: "macos",
      home,
      proxyMode: "local_proxy",
      localProxyPort: 8765,
      mergedManifest: manifest,
      backupDir: join(home, "backups"),
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied.length, 4);

    const snapshot = await scanDesktop({
      deviceId: "device-1",
      agentVersion: "0.1.0",
      orgSlug: "acme",
      os: "macos",
      home,
      manifestState: {
        fetchedAt: "2026-07-09T00:00:00.000Z",
        proxyMode: "local_proxy",
        pollIntervalMinutes: 10,
        bundles: [
          {
            bundleId: "bundle-1",
            bundleVersionId: "version-1",
            slug: "engineering",
            version: 1,
            manifest,
          },
        ],
      },
      skillPacksState: { packs: [] },
      keychainKeys: [],
      localProxyPort: 8765,
      capturedAt: "2026-07-09T00:00:00.000Z",
    });

    assert.deepEqual(Object.keys(snapshot.clientTargets).sort(), [
      "antigravity",
      "claude-code",
      "codex",
      "copilot-cli",
      "cursor",
      "gemini-cli",
      "opencode",
      "vscode",
    ]);
    for (const clientTarget of ["cursor", "claude-code", "gemini-cli", "antigravity"] as const) {
      const inventory = snapshot.clientTargets[clientTarget];
      const flat = inventory ? flattenClientTargetInventory(inventory) : null;
      assert.equal(flat?.mcpServers[0]?.id, "github");
      assert.equal(flat?.mcpServers[0]?.proxyRouted, true);
    }
    assert.deepEqual(snapshot.drift, []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
