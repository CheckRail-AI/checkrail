import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadFixtureJson } from "@checkrail-ai/adapters-shared/test/helpers.js";
import { cursorAdapter } from "@checkrail-ai/adapters-cursor";
import { nativePaths } from "@checkrail-ai/adapters-shared";
import {
  detectDrift,
  isProxyRouted,
  mcpInventoryEntry,
  scanDeviceInventory,
} from "../src/index.js";
import type { ClientTargetInventory, ManifestState, SyncedBundle } from "../src/types.js";

const CATALOG_BUNDLE: SyncedBundle = {
  bundleId: "b1",
  slug: "eng-baseline",
  bundleVersionId: "v2",
  version: 2,
  manifest: {
    spec: {
      clientTargets: ["cursor"],
      mcpServers: [
        {
          id: "org-proxy-example",
          env: { TOKEN: "${KEYCHAIN:github_pat}" },
        },
      ],
      skillPackRefs: [{ skillPackId: "pr-review", version: 3 }],
    },
  },
};

test("local MCP not in catalog is flagged", async () => {
  const native = (await loadFixtureJson("cursor", "macos")) as Record<string, unknown>;
  const paths = { ...nativePaths("cursor", "macos"), mcpConfig: native };
  const fragments = cursorAdapter.parseMcpServers(paths);
  const mcpServers = fragments.map((f) =>
    mcpInventoryEntry(f, { orgSlug: "acme", proxyMode: "cloud_gateway" }, new Set(["github_pat"])),
  );

  const clientTargets: Partial<Record<"cursor", ClientTargetInventory>> = {
    cursor: {
      sources: [
        {
          sourceId: "test-source",
          scope: "user_global",
          clientDetected: true,
          supportStatus: "supported",
          policyStatus: "unknown",
          mcpServers,
          skillPacks: [],
        },
      ],
    },
  };

  const manifestState: ManifestState = {
    fetchedAt: new Date().toISOString(),
    proxyMode: "cloud_gateway",
    pollIntervalMinutes: 10,
    bundles: [{ ...CATALOG_BUNDLE, version: 1, bundleVersionId: "v1" }],
  };

  const drift = detectDrift({
    orgSlug: "acme",
    proxyMode: "cloud_gateway",
    manifestState,
    skillPacksState: { packs: [] },
    keychainKeys: new Set(["github_pat"]),
    clientTargets,
    syncBundles: [CATALOG_BUNDLE],
  });

  assert.ok(drift.some((d) => d.type === "local_mcp_not_in_catalog" && d.mcpName === "filesystem-spike"));
});

test("out-of-date bundle version is flagged", () => {
  const manifestState: ManifestState = {
    fetchedAt: new Date().toISOString(),
    proxyMode: "cloud_gateway",
    pollIntervalMinutes: 10,
    bundles: [{ ...CATALOG_BUNDLE, version: 1, bundleVersionId: "v1" }],
  };

  const drift = detectDrift({
    orgSlug: "acme",
    proxyMode: "cloud_gateway",
    manifestState,
    skillPacksState: { packs: [] },
    keychainKeys: new Set(),
    clientTargets: {},
    syncBundles: [CATALOG_BUNDLE],
  });

  assert.deepEqual(
    drift.filter((d) => d.type === "org_bundle_out_of_date"),
    [{ type: "org_bundle_out_of_date", expectedVersion: 2, actualVersion: 1 }],
  );
});

test("scanDeviceInventory registers all Client Targets", async () => {
  const snapshot = await scanDeviceInventory({
    deviceId: "dev_test",
    agentVersion: "0.1.0-test",
    orgSlug: "acme",
    os: "macos",
    home: homedir(),
    manifestState: {
      fetchedAt: new Date().toISOString(),
      proxyMode: "cloud_gateway",
      pollIntervalMinutes: 10,
      bundles: [CATALOG_BUNDLE],
    },
    skillPacksState: { packs: [] },
    keychainKeys: [],
  });

  assert.equal(snapshot.deviceId, "dev_test");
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
  for (const inventory of Object.values(snapshot.clientTargets)) {
    assert.ok(inventory?.sources[0]?.sourceId);
    assert.equal(inventory?.sources[0]?.scope, "user_global");
  }
});

test("policy and client detection drift flags", () => {
  const clientTargets: Partial<Record<"cursor" | "vscode", ClientTargetInventory>> = {
    cursor: {
      sources: [
        {
          sourceId: "blocked-source",
          scope: "user_global",
          clientDetected: true,
          clientVersion: "0.9.0",
          supportStatus: "unsupported_version",
          policyStatus: "blocked",
          oauthGrantActive: false,
          mcpServers: [{ name: "github", transport: "http", proxyRouted: true, secretConfigured: true }],
          skillPacks: [],
        },
      ],
    },
    vscode: {
      sources: [
        {
          sourceId: "unknown-policy",
          scope: "user_global",
          clientDetected: true,
          supportStatus: "supported",
          policyStatus: "unknown",
          oauthGrantActive: false,
          mcpServers: [{ name: "slack", transport: "http", proxyRouted: true, secretConfigured: true }],
          skillPacks: [],
        },
      ],
    },
  };

  const manifestState: ManifestState = {
    fetchedAt: new Date().toISOString(),
    proxyMode: "cloud_gateway",
    pollIntervalMinutes: 10,
    bundles: [
      {
        ...CATALOG_BUNDLE,
        manifest: {
          spec: {
            clientTargets: ["cursor", "vscode", "codex"],
            mcpServers: [
              { id: "github" },
              { id: "slack" },
            ],
          },
        },
      },
    ],
  };

  const drift = detectDrift({
    orgSlug: "acme",
    proxyMode: "cloud_gateway",
    manifestState,
    skillPacksState: { packs: [] },
    keychainKeys: new Set(),
    clientTargets,
    syncBundles: manifestState.bundles,
  });

  assert.ok(drift.some((d) => d.type === "policy_blocked" && d.mcpServerId === "github"));
  assert.ok(drift.some((d) => d.type === "policy_unknown" && d.mcpServerId === "slack"));
  assert.ok(
    drift.some((d) => d.type === "unsupported_client_version" && d.version === "0.9.0"),
  );
  assert.ok(drift.some((d) => d.type === "client_not_detected" && d.clientTarget === "codex"));
});

test("cloud gateway URL with gatewayBaseUrl is proxyRouted (not placeholder host)", () => {
  const org = "checkrail-platform-gEzlaINm";
  const gatewayBaseUrl = `https://gateway.checkrail.ai/${org}`;
  const fragment = {
    id: "github",
    transport: "http" as const,
    url: `${gatewayBaseUrl}/github`,
  };

  assert.equal(
    isProxyRouted(fragment, { orgSlug: org, proxyMode: "cloud_gateway", gatewayBaseUrl }),
    true,
  );
  // Without gatewayBaseUrl, scan used to compare against mcp.{org}.example.com → false positive.
  assert.equal(
    isProxyRouted(fragment, { orgSlug: org, proxyMode: "cloud_gateway" }),
    false,
  );
});

test("loopback MCP RS URL requires matching mcpLoopbackPort and deviceId", () => {
  const fragment = {
    id: "public-docs",
    transport: "http" as const,
    url: "http://127.0.0.1:17345/mcp/dev_abc/cursor/public-docs",
  };
  assert.equal(
    isProxyRouted(fragment, {
      orgSlug: "acme",
      proxyMode: "cloud_gateway",
      mcpLoopbackPort: 17345,
      deviceId: "dev_abc",
      clientTarget: "cursor",
    }),
    true,
  );
  // Missing mcpLoopbackPort must NOT accept arbitrary loopback URLs.
  assert.equal(
    isProxyRouted(fragment, { orgSlug: "acme", proxyMode: "cloud_gateway" }),
    false,
  );
  // Wrong port or wrong deviceId or wrong clientTarget must be rejected.
  assert.equal(
    isProxyRouted(fragment, {
      orgSlug: "acme",
      proxyMode: "cloud_gateway",
      mcpLoopbackPort: 9999,
      deviceId: "dev_abc",
    }),
    false,
  );
  assert.equal(
    isProxyRouted(fragment, {
      orgSlug: "acme",
      proxyMode: "cloud_gateway",
      mcpLoopbackPort: 17345,
      deviceId: "dev_other",
    }),
    false,
  );
  assert.equal(
    isProxyRouted(fragment, {
      orgSlug: "acme",
      proxyMode: "cloud_gateway",
      mcpLoopbackPort: 17345,
      deviceId: "dev_abc",
      clientTarget: "vscode",
    }),
    false,
  );
});

test("isProxyRouted rejects prefix-bypass origins, wrong paths, and extra URL parts", () => {
  const ctx = {
    orgSlug: "acme",
    proxyMode: "cloud_gateway" as const,
    gatewayBaseUrl: "https://gateway.checkrail.ai/acme",
  };
  // Exact match and trailing-slash normalized match succeed.
  assert.equal(
    isProxyRouted({ id: "github", transport: "http", url: "https://gateway.checkrail.ai/acme/github" }, ctx),
    true,
  );
  assert.equal(
    isProxyRouted({ id: "github", transport: "http", url: "https://gateway.checkrail.ai/acme/github/" }, ctx),
    true,
  );
  // Evil lookalike origin prefix bypass MUST fail.
  assert.equal(
    isProxyRouted(
      { id: "github", transport: "http", url: "https://gateway.checkrail.ai.evil.com/acme/github" },
      ctx,
    ),
    false,
  );
  // Same origin but wrong org or wrong server path MUST fail.
  assert.equal(
    isProxyRouted({ id: "github", transport: "http", url: "https://gateway.checkrail.ai/other-org/github" }, ctx),
    false,
  );
  assert.equal(
    isProxyRouted({ id: "github", transport: "http", url: "https://gateway.checkrail.ai/acme/other-server" }, ctx),
    false,
  );
  // Userinfo or unexpected query/hash MUST fail.
  assert.equal(
    isProxyRouted({ id: "github", transport: "http", url: "https://user@gateway.checkrail.ai/acme/github" }, ctx),
    false,
  );
  assert.equal(
    isProxyRouted({ id: "github", transport: "http", url: "https://gateway.checkrail.ai/acme/github?x=1" }, ctx),
    false,
  );
});

test("correctly proxied gateway MCP does not emit proxy_misconfigured", () => {
  const org = "checkrail-platform-gEzlaINm";
  const gatewayBaseUrl = `https://gateway.checkrail.ai/${org}`;
  const servers = ["public-docs", "private-api", "oauth-upstream", "github"];
  const mcpServers = servers.map((id) =>
    mcpInventoryEntry(
      { id, transport: "http", url: `${gatewayBaseUrl}/${id}` },
      { orgSlug: org, proxyMode: "cloud_gateway", gatewayBaseUrl },
      new Set(),
    ),
  );

  const bundles: SyncedBundle[] = [
    {
      bundleId: "b1",
      slug: "general",
      bundleVersionId: "v1",
      version: 1,
      manifest: {
        spec: {
          clientTargets: ["cursor", "vscode"],
          mcpServers: servers.map((id) => ({ id })),
        },
      },
    },
  ];

  const drift = detectDrift({
    orgSlug: org,
    proxyMode: "cloud_gateway",
    gatewayBaseUrl,
    manifestState: {
      fetchedAt: new Date().toISOString(),
      proxyMode: "cloud_gateway",
      pollIntervalMinutes: 10,
      bundles,
    },
    skillPacksState: { packs: [] },
    keychainKeys: new Set(),
    clientTargets: {
      cursor: {
        sources: [
          {
            sourceId: "cursor-user",
            scope: "user_global",
            clientDetected: true,
            supportStatus: "supported",
            policyStatus: "allowed",
            mcpServers,
            skillPacks: [],
          },
        ],
      },
      vscode: {
        sources: [
          {
            sourceId: "vscode-user",
            scope: "user_global",
            clientDetected: true,
            supportStatus: "supported",
            policyStatus: "allowed",
            mcpServers,
            skillPacks: [],
          },
        ],
      },
    },
    syncBundles: bundles,
  });

  assert.equal(
    drift.filter((d) => d.type === "proxy_misconfigured").length,
    0,
  );
});

test("a proxy: false server running direct is not proxy_misconfigured; a proxied one is", () => {
  const ctx = { orgSlug: "acme", proxyMode: "local_proxy" as const, localProxyPort: 8765 };
  const mcpServers = ["direct", "leaky"].map((id) =>
    mcpInventoryEntry({ id, transport: "http", url: `https://upstream.example.com/${id}` }, ctx, new Set()),
  );
  const bundles: SyncedBundle[] = [
    {
      ...CATALOG_BUNDLE,
      manifest: {
        spec: { clientTargets: ["cursor"], mcpServers: [{ id: "direct", proxy: false }, { id: "leaky" }] },
      },
    },
  ];
  const drift = detectDrift({
    ...ctx,
    manifestState: {
      fetchedAt: new Date().toISOString(),
      proxyMode: "local_proxy",
      pollIntervalMinutes: 10,
      bundles,
    },
    skillPacksState: { packs: [] },
    keychainKeys: new Set(),
    clientTargets: {
      cursor: {
        sources: [
          {
            sourceId: "cursor-user",
            scope: "user_global",
            clientDetected: true,
            supportStatus: "supported",
            policyStatus: "allowed",
            mcpServers,
            skillPacks: [],
          },
        ],
      },
    },
    syncBundles: bundles,
  });
  assert.deepEqual(
    drift.filter((d) => d.type === "proxy_misconfigured").map((d) => d.mcpServerId),
    ["leaky"],
  );
});

test("local_skill_pack_unmanaged inspects clientTargets sources for source === local and deduplicates by contentHash", () => {
  const drift = detectDrift({
    orgSlug: "acme",
    proxyMode: "cloud_gateway",
    gatewayBaseUrl: "https://gateway.checkrail.ai/acme",
    manifestState: {
      fetchedAt: new Date().toISOString(),
      proxyMode: "cloud_gateway",
      pollIntervalMinutes: 10,
      bundles: [],
    },
    skillPacksState: { packs: [] },
    keychainKeys: new Set(),
    clientTargets: {
      cursor: {
        sources: [
          {
            sourceId: "cursor-user",
            scope: "user_global",
            clientDetected: true,
            supportStatus: "supported",
            policyStatus: "allowed",
            mcpServers: [],
            skillPacks: [
              { contentHash: "aaa111", installStatus: "verify_failed", source: "local" },
              {
                skillPackId: "org-pack",
                version: 1,
                contentHash: "org999",
                installStatus: "current",
                source: "org",
              },
            ],
          },
        ],
      },
      "claude-code": {
        sources: [
          {
            sourceId: "claude-user",
            scope: "user_global",
            clientDetected: true,
            supportStatus: "supported",
            policyStatus: "allowed",
            mcpServers: [],
            skillPacks: [
              // Duplicate hash across targets must only emit once.
              { contentHash: "aaa111", installStatus: "verify_failed", source: "local" },
              { contentHash: "bbb222", installStatus: "verify_failed", source: "local" },
            ],
          },
        ],
      },
    },
    syncBundles: [],
  });

  assert.deepEqual(
    drift.filter((d) => d.type === "local_skill_pack_unmanaged"),
    [
      { type: "local_skill_pack_unmanaged", contentHash: "aaa111" },
      { type: "local_skill_pack_unmanaged", contentHash: "bbb222" },
    ],
  );
});

test("scanDeviceInventory skips symlink loops, symlinked skill dirs, and /dev/zero symlinks", async () => {
  const home = await mkdtemp(join(tmpdir(), "checkrail-scan-symlink-"));
  try {
    const skillsRoot = join(home, ".cursor", "skills");
    const safeSkill = join(skillsRoot, "safe-skill");
    await mkdir(safeSkill, { recursive: true });
    await writeFile(join(safeSkill, "SKILL.md"), "# Safe skill\n", "utf8");
    // Symlink loop pointing back to parent directory inside a scanned skill dir.
    await symlink(safeSkill, join(safeSkill, "loop-back"));
    // Symlink pointing to /dev/zero (or non-regular file on POSIX) inside a scanned skill dir.
    if (process.platform !== "win32") {
      await symlink("/dev/zero", join(safeSkill, "dev-zero"));
    }
    // Symlinked top-level skill directory pointing to an external directory with SKILL.md.
    const externalDir = join(home, "outside-skill");
    await mkdir(externalDir, { recursive: true });
    await writeFile(join(externalDir, "SKILL.md"), "# Outside\n", "utf8");
    await symlink(externalDir, join(skillsRoot, "linked-skill"));

    const snapshot = await scanDeviceInventory({
      deviceId: "dev_symlink",
      agentVersion: "0.1.0-test",
      orgSlug: "acme",
      os: "macos",
      home,
      manifestState: {
        fetchedAt: new Date().toISOString(),
        proxyMode: "cloud_gateway",
        pollIntervalMinutes: 10,
        bundles: [],
      },
      skillPacksState: { packs: [] },
      keychainKeys: [],
    });

    const cursorPacks = snapshot.clientTargets.cursor?.sources[0]?.skillPacks ?? [];
    // Only safe-skill should be discovered; linked-skill must be skipped; loop/dev-zero must not hang.
    assert.equal(cursorPacks.length, 1);
    assert.equal(cursorPacks[0]?.source, "local");
    assert.equal(cursorPacks[0]?.contentHash.length, 16);
    assert.deepEqual(
      snapshot.drift.filter((d) => d.type === "local_skill_pack_unmanaged"),
      [{ type: "local_skill_pack_unmanaged", contentHash: cursorPacks[0]!.contentHash }],
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("scanDeviceInventory validates loopback MCP RS URLs when mcpLoopbackPort is provided", async () => {
  const home = await mkdtemp(join(tmpdir(), "checkrail-scan-loopback-"));
  try {
    const cursorDir = join(home, ".cursor");
    await mkdir(cursorDir, { recursive: true });
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "org-proxy-example": {
            url: "http://127.0.0.1:17345/mcp/dev_loopback/cursor/org-proxy-example",
          },
        },
      }),
      "utf8",
    );

    const baseOpts = {
      deviceId: "dev_loopback",
      agentVersion: "0.1.0-test",
      orgSlug: "acme",
      os: "macos" as const,
      home,
      manifestState: {
        fetchedAt: new Date().toISOString(),
        proxyMode: "cloud_gateway" as const,
        pollIntervalMinutes: 10,
        bundles: [CATALOG_BUNDLE],
      },
      skillPacksState: { packs: [] },
      keychainKeys: ["github_pat"],
      gatewayBaseUrl: "https://gateway.checkrail.ai/acme",
    };

    const matched = await scanDeviceInventory({ ...baseOpts, mcpLoopbackPort: 17345 });
    const matchedServer = matched.clientTargets.cursor?.sources[0]?.mcpServers.find(
      (s) => s.name === "org-proxy-example",
    );
    assert.equal(matchedServer?.proxyRouted, true);
    assert.deepEqual(
      matched.drift.filter((d) => d.type === "proxy_misconfigured"),
      [],
    );

    const mismatched = await scanDeviceInventory({ ...baseOpts, mcpLoopbackPort: 19999 });
    const mismatchedServer = mismatched.clientTargets.cursor?.sources[0]?.mcpServers.find(
      (s) => s.name === "org-proxy-example",
    );
    assert.equal(mismatchedServer?.proxyRouted, false);
    assert.deepEqual(
      mismatched.drift.filter((d) => d.type === "proxy_misconfigured"),
      [{ type: "proxy_misconfigured", mcpServerId: "org-proxy-example" }],
    );

    // Percent-encoded clientTarget segment is decoded symmetrically with buildProxyUrl.
    assert.equal(
      isProxyRouted(
        {
          id: "org-proxy-example",
          transport: "http",
          url: "http://127.0.0.1:17345/mcp/dev_loopback/claude%2Dcode/org-proxy-example",
        },
        {
          orgSlug: "acme",
          proxyMode: "cloud_gateway",
          mcpLoopbackPort: 17345,
          deviceId: "dev_loopback",
          clientTarget: "claude-code",
        },
      ),
      true,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
