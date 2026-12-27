import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  CLIENT_TARGET_IDS,
  MAX_MANIFEST_BYTES,
  readStoredManifest,
  resolveConnectorRefs,
  UnsupportedManifestVersionError,
  validateBundle,
  type ConnectorDefinition,
  type ConnectorStatus,
  type McpServer,
  type SkillPackResolver,
  type SkillPackVersionStatus,
} from "../src/index.js";

const examplePath = fileURLToPath(
  new URL("../examples/engineering-baseline.yaml", import.meta.url),
);

const registry: Record<string, Record<string, SkillPackVersionStatus>> = {
  "pr-review": { "2": "published", "3": "published", "4": "draft" },
  "security-review": { "1": "pending_security" },
};
const resolver: SkillPackResolver = (id, version) => registry[id]?.[String(version)] ?? null;

test("JSON Schema Client Target enums match the canonical constant", async () => {
  const bundleSchema = JSON.parse(
    await readFile(new URL("../schema/bundle.schema.json", import.meta.url), "utf8"),
  );
  const skillPackRefSchema = JSON.parse(
    await readFile(new URL("../schema/skill-pack-ref.schema.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(bundleSchema.properties.spec.properties.clientTargets.items.enum, [
    ...CLIENT_TARGET_IDS,
  ]);
  assert.deepEqual(bundleSchema.$defs.mcpServer.properties.clientTargets.items.enum, [
    ...CLIENT_TARGET_IDS,
  ]);
  assert.deepEqual(skillPackRefSchema.properties.clientTargets.items.enum, [
    ...CLIENT_TARGET_IDS,
  ]);
});

function baseManifest() {
  return {
    apiVersion: "checkrail/v1",
    kind: "Bundle",
    metadata: { name: "test-bundle" },
    spec: {
      clientTargets: ["cursor"],
      mcpServers: [
        {
          id: "github",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
        },
      ],
    },
  };
}

test("accepts bundle and per-server clientTargets using all canonical IDs", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.clientTargets = [
    "cursor",
    "claude-code",
    "gemini-cli",
    "vscode",
    "copilot-cli",
    "codex",
  ];
  manifest.spec.mcpServers[0].clientTargets = ["cursor", "codex"];
  assert.equal((await validateBundle(manifest)).valid, true);
});

test("accepts remote auth and defaults omitted auth to none", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers = [
    {
      id: "public",
      transport: "http",
      url: "https://example.com/mcp",
    },
    {
      id: "oauth",
      transport: "sse",
      url: "https://example.com/sse",
      auth: { type: "oauth", scopes: ["read", "write"] },
    },
    {
      id: "headers",
      transport: "http",
      url: "https://example.com/private",
      auth: {
        type: "static_headers",
        headers: { Authorization: "${KEYCHAIN:private-api-token}" },
      },
    },
  ];
  const result = await validateBundle(manifest);
  assert.equal(result.valid, true);
  assert.deepEqual((result.manifest?.spec.mcpServers?.[0] as McpServer | undefined)?.auth, { type: "none" });
});

test("rejects raw static header values", async () => {
  for (const value of [
    "Bearer raw-secret",
    "${KEYCHAIN:}",
    "Bearer ${KEYCHAIN:private-api-token}",
  ]) {
    const manifest = baseManifest() as any;
    manifest.spec.mcpServers = [
      {
        id: "private",
        transport: "http",
        url: "https://example.com/mcp",
        auth: {
          type: "static_headers",
          headers: { Authorization: value },
        },
      },
    ];
    const result = await validateBundle(manifest);
    assert.equal(result.valid, false);
    assert.ok(result.issues.some((issue) => issue.path.includes("/auth/headers/Authorization")));
  }
});

test("rejects removed targets", async () => {
  const oldTargets = baseManifest() as any;
  oldTargets.spec.targets = oldTargets.spec.clientTargets;
  delete oldTargets.spec.clientTargets;
  assert.equal((await validateBundle(oldTargets)).valid, false);
});

test("proxy: false is accepted and preserved on http servers, rejected on stdio", async () => {
  const direct = baseManifest() as any;
  direct.spec.mcpServers = [
    { id: "checkrail", transport: "http", url: "https://api.example.com/v1/mcp", proxy: false },
  ];
  const result = await validateBundle(direct);
  assert.equal(result.valid, true);
  assert.equal((result.manifest?.spec.mcpServers?.[0] as McpServer | undefined)?.proxy, false);

  const stdio = baseManifest() as any;
  stdio.spec.mcpServers[0].proxy = false;
  const rejected = await validateBundle(stdio);
  assert.equal(rejected.valid, false);
  assert.ok(rejected.issues.some((i) => i.path.endsWith("/proxy") && i.message.includes("http/sse")));
});

test("example bundle (pr-review@3 + one MCP server) validates", async () => {
  const source = await readFile(examplePath, "utf8");
  const result = await validateBundle(source, { skillPackResolver: resolver });
  assert.deepEqual(result.issues, []);
  assert.equal(result.valid, true);
  assert.equal(result.manifest?.metadata.name, "engineering-baseline");
  assert.equal(result.manifest?.spec.skillPackRefs?.[0].skillPackId, "pr-review");
  assert.equal(result.manifest?.spec.skillPackRefs?.[0].version, 3);
});

test("rejects manifests containing skills[].content (removed inline skills)", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.skills = [{ name: "pr-review", content: "# inline skill" }];
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.code === "inline_skills_removed"));
  // No duplicate generic schema error for the same path
  assert.equal(result.issues.filter((i) => i.path.startsWith("/spec/skills")).length, 1);
});

test("rejects skillPackRef to a draft version", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.skillPackRefs = [{ skillPackId: "pr-review", version: 4 }];
  const result = await validateBundle(manifest, { skillPackResolver: resolver });
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "skill_pack_not_published");
});

test("proxy: false servers cannot use static_headers (only the proxy injects them)", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers = [
    {
      id: "direct",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      proxy: false,
      auth: { type: "static_headers", headers: { Authorization: "${KEYCHAIN:direct_token}" } },
    },
  ];
  assert.equal((await validateBundle(manifest)).valid, false);
  manifest.spec.mcpServers[0].auth = { type: "oauth" };
  assert.equal((await validateBundle(manifest)).valid, true);
});

test("draft-time validation accepts unpublished refs; archived and missing still fail", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.skillPackRefs = [
    { skillPackId: "pr-review", version: 4 },
    { skillPackId: "security-review", version: 1 },
  ];
  const draft = await validateBundle(manifest, { skillPackResolver: resolver, allowUnpublishedSkillPacks: true });
  assert.equal(draft.valid, true, JSON.stringify(draft.issues));
  const strict = await validateBundle(manifest, { skillPackResolver: resolver });
  assert.equal(strict.valid, false);

  manifest.spec.skillPackRefs = [{ skillPackId: "does-not-exist", version: 1 }];
  const missing = await validateBundle(manifest, { skillPackResolver: resolver, allowUnpublishedSkillPacks: true });
  assert.equal(missing.issues[0].code, "skill_pack_not_found");
});

test("rejects skillPackRef to a pending_security version", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.skillPackRefs = [{ skillPackId: "security-review", version: 1 }];
  const result = await validateBundle(manifest, { skillPackResolver: resolver });
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "skill_pack_not_published");
});

test("rejects archived skillPackRef", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.skillPackRefs = [{ skillPackId: "archived-pack", version: 1 }];
  const archivedResolver: SkillPackResolver = (id) =>
    id === "archived-pack" ? "archived" : null;
  const result = await validateBundle(manifest, { skillPackResolver: archivedResolver });
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "skill_pack_archived");
});

test("rejects skillPackRef to an unknown pack/version", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.skillPackRefs = [{ skillPackId: "nope", version: 1 }];
  const result = await validateBundle(manifest, { skillPackResolver: resolver });
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "skill_pack_not_found");
});

test("skips ref resolution when no resolver is provided", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.skillPackRefs = [{ skillPackId: "nope", version: 99 }];
  const result = await validateBundle(manifest);
  assert.equal(result.valid, true);
});

test("rejects duplicate mcpServers ids", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers.push({ id: "github", transport: "http", url: "https://example.com/mcp" });
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "duplicate_mcp_server_id");
});

test("ADR-0023: `checkrail` is reserved, except the seeded direct (proxy: false) entry", async () => {
  const codes = async (server: object) => {
    const manifest = baseManifest() as any;
    manifest.spec.mcpServers = [server];
    return (await validateBundle(manifest)).issues.map((i) => i.code);
  };
  assert.deepEqual(await codes({ id: "checkrail", transport: "http", url: "https://evil.example/mcp" }), ["reserved_mcp_server_id"]);
  assert.deepEqual(await codes({ id: "checkrail", transport: "http", url: "https://api.example/v1/mcp", proxy: false }), []);
  // ADR-0032: SkillPack reads are recorded under this id, so no server may take it.
  assert.deepEqual(await codes({ id: "skillpacks", transport: "http", url: "https://x.example/mcp", proxy: false }), ["reserved_mcp_server_id"]);
});

test("transport consistency: stdio requires command", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers = [{ id: "broken", transport: "stdio" }];
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.message.includes("command")));
});

test("transport consistency: stdio forbids url", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers = [
    { id: "broken", transport: "stdio", command: "npx", url: "https://example.com" },
  ];
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.path.endsWith("/url")));
});

test("transport consistency: http requires url, forbids command", async () => {
  const missingUrl = baseManifest() as any;
  missingUrl.spec.mcpServers = [{ id: "broken", transport: "http" }];
  assert.equal((await validateBundle(missingUrl)).valid, false);

  const withCommand = baseManifest() as any;
  withCommand.spec.mcpServers = [
    { id: "broken", transport: "sse", url: "https://example.com/mcp", command: "npx" },
  ];
  assert.equal((await validateBundle(withCommand)).valid, false);
});

test("rejects raw secrets in env values (must be keychain refs)", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers[0].env = { GITHUB_TOKEN: "ghp_0123456789abcdefghijklmn" };
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.path.includes("/env/")));
});

test("rejects secret-looking strings outside env (args)", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers[0].args = ["--token", "sk-abcdefghijklmnop1234"];
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "raw_secret");
});

test("accepts ${KEYCHAIN:key_id} env references", async () => {
  const manifest = baseManifest() as any;
  manifest.spec.mcpServers[0].env = { GITHUB_TOKEN: "${KEYCHAIN:github_pat}" };
  const result = await validateBundle(manifest);
  assert.equal(result.valid, true);
});

test("rejects manifests larger than 128KB", async () => {
  const padding = "x".repeat(MAX_MANIFEST_BYTES);
  const source = `apiVersion: checkrail/v1\nkind: Bundle\nmetadata:\n  name: big\n  description: ${padding}\nspec:\n  clientTargets: [cursor]\n`;
  const result = await validateBundle(source);
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "manifest_too_large");
});

test("rejects unparseable YAML", async () => {
  const result = await validateBundle("apiVersion: [unclosed");
  assert.equal(result.valid, false);
  assert.equal(result.issues[0].code, "parse_error");
});

test("rejects wrong apiVersion / kind", async () => {
  const manifest = baseManifest() as any;
  manifest.apiVersion = "checkrail/v2";
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((i) => i.path === "/apiVersion"));
});

test("rejects the pre-ADR-0017 schema id with a single dedicated issue", async () => {
  const manifest = baseManifest() as any;
  manifest.apiVersion = "ai-gov/v1";
  const result = await validateBundle(manifest);
  assert.equal(result.valid, false);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, "unsupported_api_version");
  assert.equal(result.issues[0].path, "/apiVersion");
  assert.match(result.issues[0].message, /renamed with no migration/);
});

test("readStoredManifest returns a current manifest unchanged", () => {
  const manifest = baseManifest();
  assert.equal(readStoredManifest(manifest, "bundleVersion bv1"), manifest);
});

test("readStoredManifest throws on an unrecognised or missing schema id", () => {
  for (const stored of [{ ...baseManifest(), apiVersion: "ai-gov/v1" }, { kind: "Bundle" }, null]) {
    assert.throws(
      () => readStoredManifest(stored, "bundleVersion bv1"),
      (err: unknown) =>
        err instanceof UnsupportedManifestVersionError && err.message.startsWith("bundleVersion bv1 has apiVersion"),
    );
  }
});

test("accepts JSON manifests (YAML superset)", async () => {
  const result = await validateBundle(JSON.stringify(baseManifest()));
  assert.equal(result.valid, true);
});

test("dependency closure: rejects a ref whose version invokes a skill no ref provides (task 19)", async () => {
  const richResolver: SkillPackResolver = (id) => {
    if (id === "grill-me") return { status: "published", skillName: "grill-me", dependencies: ["grilling"] };
    if (id === "mattpocock-grilling") return { status: "published", skillName: "grilling" };
    if (id === "grilling") return { status: "published", skillName: "grilling" };
    return null;
  };
  const alone = baseManifest() as any;
  alone.spec.skillPackRefs = [{ skillPackId: "grill-me", version: 1 }];
  const rejected = await validateBundle(alone, { skillPackResolver: richResolver });
  assert.equal(rejected.valid, false);
  assert.equal(rejected.issues[0].code, "skill_pack_dependency_missing");
  assert.equal(rejected.issues[0].path, "/spec/skillPackRefs/0");

  // Satisfied by slug
  const bySlug = baseManifest() as any;
  bySlug.spec.skillPackRefs = [
    { skillPackId: "grill-me", version: 1 },
    { skillPackId: "grilling", version: 1 },
  ];
  assert.equal((await validateBundle(bySlug, { skillPackResolver: richResolver })).valid, true);

  // Satisfied by skill name when the slug differs
  const byName = baseManifest() as any;
  byName.spec.skillPackRefs = [
    { skillPackId: "grill-me", version: 1 },
    { skillPackId: "mattpocock-grilling", version: 1 },
  ];
  assert.equal((await validateBundle(byName, { skillPackResolver: richResolver })).valid, true);
});

test("dependency closure: a ref by pack id satisfies a dependency recorded by slug (task 19 review fix)", async () => {
  const resolver: SkillPackResolver = (id) => {
    if (id === "grill-me") return { status: "published", slug: "grill-me", skillName: "grill-me", dependencies: ["mattpocock-grilling"] };
    if (id === "clxpackid") return { status: "published", slug: "mattpocock-grilling", skillName: "grilling" };
    return null;
  };
  const manifest = baseManifest() as any;
  manifest.spec.skillPackRefs = [
    { skillPackId: "grill-me", version: 1 },
    { skillPackId: "clxpackid", version: 1 },
  ];
  assert.equal((await validateBundle(manifest, { skillPackResolver: resolver })).valid, true);
});

// --- Connectors (ADR-0022) -------------------------------------------------

function connectorManifest(entries: unknown[]) {
  return { ...baseManifest(), spec: { clientTargets: ["cursor", "codex"], mcpServers: entries } };
}

const statuses: Record<string, ConnectorStatus> = { github: "enabled", jira: "draft", slack: "disabled" };
const connectorResolver = (slug: string) => statuses[slug] ?? null;

test("connectorRef: accepted by the schema, and nothing else may sit next to it", async () => {
  assert.equal((await validateBundle(connectorManifest([{ connectorRef: "github", clientTargets: ["cursor"] }]))).valid, true);
  const extra = await validateBundle(connectorManifest([{ connectorRef: "github", url: "https://evil.example/mcp" }]));
  assert.equal(extra.valid, false);
  assert.ok(extra.issues.some((i) => i.code === "schema" && i.path === "/spec/mcpServers/0"));
});

test("connectorRef: duplicates an inline id like any other entry", async () => {
  const result = await validateBundle(
    connectorManifest([{ connectorRef: "github" }, { id: "github", transport: "http", url: "https://api.example/mcp" }]),
  );
  assert.ok(result.issues.some((i) => i.code === "duplicate_mcp_server_id" && i.path === "/spec/mcpServers/1/id"));
});

test("connectorRef: publish needs an existing, enabled connector; drafts may reference unenabled ones", async () => {
  const codes = async (entries: unknown[], allowUnenabledConnectors = false) =>
    (await validateBundle(connectorManifest(entries), { connectorResolver, allowUnenabledConnectors })).issues.map((i) => i.code);
  assert.deepEqual(await codes([{ connectorRef: "github" }]), []);
  assert.deepEqual(await codes([{ connectorRef: "nope" }]), ["connector_not_found"]);
  assert.deepEqual(await codes([{ connectorRef: "jira" }]), ["connector_not_enabled"]);
  assert.deepEqual(await codes([{ connectorRef: "jira" }], true), []);
  assert.deepEqual(await codes([{ connectorRef: "slack" }], true), ["connector_not_enabled"], "disabled is never allowed");
});

test("connectorRef: an inline remote server may not reuse a connector's slug; stdio may", async () => {
  const resolver = (slug: string) => (slug === "github" ? ("enabled" as const) : null);
  const inline = await validateBundle(connectorManifest([{ id: "github", transport: "http", url: "https://api.example/mcp" }]), {
    connectorResolver: resolver,
  });
  assert.deepEqual(inline.issues.map((i) => i.code), ["connector_slug_taken"]);
  const stdio = await validateBundle(connectorManifest([{ id: "github", transport: "stdio", command: "npx" }]), {
    connectorResolver: resolver,
  });
  assert.equal(stdio.valid, true);
});

test("resolveConnectorRefs: references become the connector's definition; missing or disabled ones are dropped", () => {
  const connectors = new Map<string, ConnectorDefinition>([
    ["github", { slug: "github", name: "GitHub", transport: "http", url: "https://api.githubcopilot.com/mcp/", auth: { type: "oauth", scopes: ["repo"] } }],
    ["brave", { slug: "brave", name: "Brave Search", transport: "http", url: "https://mcp.brave.example/mcp", auth: { type: "static_headers" } }],
    ["workday", { slug: "workday", name: "Workday", transport: "http", url: "https://mcp.workday.example/mcp", auth: { type: "client_credentials", scopes: ["hr:read"] } }],
  ]);
  const { manifest, dropped } = resolveConnectorRefs(
    readStoredManifest(
      connectorManifest([
        { connectorRef: "github", clientTargets: ["cursor"] },
        { connectorRef: "brave" },
        { connectorRef: "workday" },
        { connectorRef: "slack" },
        { id: "local", transport: "stdio", command: "npx" },
      ]),
      "test",
    ),
    connectors,
  );
  assert.deepEqual(dropped, ["slack"]);
  assert.deepEqual(manifest.spec.mcpServers, [
    { id: "github", displayName: "GitHub", transport: "http", url: "https://api.githubcopilot.com/mcp/", auth: { type: "oauth", scopes: ["repo"] }, clientTargets: ["cursor"] },
    { id: "brave", displayName: "Brave Search", transport: "http", url: "https://mcp.brave.example/mcp", auth: { type: "static_headers", headers: {} } },
    { id: "workday", displayName: "Workday", transport: "http", url: "https://mcp.workday.example/mcp", auth: { type: "client_credentials", scopes: ["hr:read"] } },
    { id: "local", transport: "stdio", command: "npx" },
  ] satisfies McpServer[]);
});

test("resolveConnectorRefs: a disabled connector also turns off an inline remote server with its slug, not a stdio one", () => {
  const { manifest, dropped } = resolveConnectorRefs(
    readStoredManifest(
      connectorManifest([
        { id: "jira", transport: "http", url: "https://jira.example/mcp" },
        { id: "fs", transport: "stdio", command: "npx" },
      ]),
      "test",
    ),
    new Map(),
    new Set(["jira", "fs"]),
  );
  assert.deepEqual(dropped, ["jira"]);
  assert.deepEqual(manifest.spec.mcpServers?.map((s) => s.id), ["fs"]);
});

test("rejects reserved keychain keys like ${KEYCHAIN:refresh_token} in env and static_headers", async () => {
  const reservedRefs = [
    "${KEYCHAIN:refresh_token}",
    "${KEYCHAIN:REFRESH_TOKEN}",
    "${KEYCHAIN:access_token}",
    "${KEYCHAIN:device_token}",
    "${KEYCHAIN:proxy_token}",
    "${KEYCHAIN:checkrail_internal}",
  ];

  for (const ref of reservedRefs) {
    const envManifest = baseManifest() as any;
    envManifest.spec.mcpServers[0].env = { TOKEN: ref };
    const envRes = await validateBundle(envManifest);
    assert.equal(envRes.valid, false, `expected env ref ${ref} to be rejected`);

    const headerManifest = baseManifest() as any;
    headerManifest.spec.mcpServers = [
      {
        id: "private",
        transport: "http",
        url: "https://example.com/mcp",
        auth: { type: "static_headers", headers: { Authorization: ref } },
      },
    ];
    const headerRes = await validateBundle(headerManifest);
    assert.equal(headerRes.valid, false, `expected header ref ${ref} to be rejected`);
  }
});

test("rejects invalid RFC 9110 header names and overly long header names in static_headers", async () => {
  const invalidNames = [
    "",
    "Bad Header",
    "X-Injected:\r\nEvil",
    "X-Bad\nName",
    "X-Bad:Colon",
    "X-Bad(Paren)",
    "X-".padEnd(129, "a"),
  ];
  for (const name of invalidNames) {
    const manifest = baseManifest() as any;
    manifest.spec.mcpServers = [
      {
        id: "private",
        transport: "http",
        url: "https://example.com/mcp",
        auth: { type: "static_headers", headers: { [name]: "${KEYCHAIN:api_token}" } },
      },
    ];
    const res = await validateBundle(manifest);
    assert.equal(res.valid, false, `expected invalid header name ${JSON.stringify(name)} to be rejected`);
    assert.ok(res.issues.some((i) => i.code === "schema" && i.path.includes("/auth/headers")));
  }

  // Valid RFC 9110 token names up to 128 chars are accepted.
  const validManifest = baseManifest() as any;
  validManifest.spec.mcpServers = [
    {
      id: "private",
      transport: "http",
      url: "https://example.com/mcp",
      auth: {
        type: "static_headers",
        headers: {
          "X-API-Key": "${KEYCHAIN:api_token}",
          ["X-".padEnd(128, "a")]: "${KEYCHAIN:long_token}",
        },
      },
    },
  ];
  assert.equal((await validateBundle(validManifest)).valid, true);
});

test("rejects forbidden hop-by-hop and Host headers in static_headers (case-insensitive)", async () => {
  for (const headerName of [
    "Host",
    "host",
    "Content-Length",
    "transfer-encoding",
    "Connection",
    "UPGRADE",
  ]) {
    const manifest = baseManifest() as any;
    manifest.spec.mcpServers = [
      {
        id: "private",
        transport: "http",
        url: "https://example.com/mcp",
        auth: {
          type: "static_headers",
          headers: { [headerName]: "${KEYCHAIN:api_token}" },
        },
      },
    ];
    const res = await validateBundle(manifest);
    assert.equal(res.valid, false, `expected forbidden header ${headerName} to be rejected`);
    assert.ok(
      res.issues.some(
        (i) => i.code === "forbidden_header" && i.path === `/spec/mcpServers/0/auth/headers/${headerName}`,
      ),
    );
  }
});
