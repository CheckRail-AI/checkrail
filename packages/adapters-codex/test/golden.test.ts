import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { nativePaths } from "@checkrail-ai/adapters-shared";
import {
  coreMcpFields,
  loadFixtureText,
  loadSkillPackDir,
  markDirect,
  DEMO_PACK_ROOT,
  DIRECT_URL,
  PROXY_CASES,
} from "@checkrail-ai/adapters-shared/test/helpers.js";
import {
  codexAdapter,
  parseCodexConfig,
  parseCodexMcpServers,
  patchCodexConfigToml,
} from "../src/index.js";

const OSS = ["macos", "windows"] as const;

for (const os of OSS) {
  test(`codex ${os}: fixture round-trip`, async () => {
    const nativeToml = await loadFixtureText("codex", os);
    const parsed = getStaticTOMLValue(parseTOML(nativeToml)) as Record<string, unknown>;
    const paths = { ...nativePaths("codex", os), mcpConfig: parsed };
    const fragments = codexAdapter.parseMcpServers(paths);
    assert.equal(fragments.length, 2);
    const patched = patchCodexConfigToml(nativeToml, fragments);
    const reparsed = parseCodexConfig(
      getStaticTOMLValue(parseTOML(patched)) as Record<string, unknown>,
    );
    assert.deepEqual(
      fragments.map((f) => ({ id: f.id, transport: f.transport, url: f.url, command: f.command, args: f.args })),
      reparsed.map((f) => ({ id: f.id, transport: f.transport, url: f.url, command: f.command, args: f.args })),
    );
  });

  test(`codex ${os}: stdio core fields survive round-trip`, async () => {
    const nativeToml = await loadFixtureText("codex", os);
    const parsed = getStaticTOMLValue(parseTOML(nativeToml)) as Record<string, unknown>;
    const fragments = parseCodexConfig(parsed);
    const patched = patchCodexConfigToml(nativeToml, fragments);
    const reparsed = parseCodexMcpServers(
      (getStaticTOMLValue(parseTOML(patched)) as { mcp_servers: Record<string, unknown> })
        .mcp_servers,
    );
    assert.deepEqual(coreMcpFields(fragments), coreMcpFields(reparsed));
  });

  test(`codex ${os}: patch preserves unrelated keys and comments`, async () => {
    const nativeToml = await loadFixtureText("codex", os);
    const parsed = getStaticTOMLValue(parseTOML(nativeToml)) as Record<string, unknown>;
    const fragments = parseCodexConfig(parsed);
    const patched = patchCodexConfigToml(nativeToml, fragments);
    assert.match(patched, /^# Codex user config/);
    assert.match(patched, /^model = "gpt-4"/m);
    const value = getStaticTOMLValue(parseTOML(patched)) as Record<string, unknown>;
    assert.equal(value.model, "gpt-4");
    assert.equal(Object.keys(value.mcp_servers as object).length, 2);
  });

  test(`codex ${os}: managed servers always use gateway`, async () => {
    const nativeToml = await loadFixtureText("codex", os);
    const parsed = getStaticTOMLValue(parseTOML(nativeToml)) as Record<string, unknown>;
    const plan = codexAdapter.renderMcpServers(parseCodexConfig(parsed), {
      proxyMode: "cloud_gateway",
      orgSlug: "acme-dev",
      gatewayBaseUrl: "https://mcp.acme-dev.example.com",
      targetOs: os,
      existingConfig: nativeToml,
      clientTarget: "codex",
    });
    assert.ok(plan.files[0]!.path.endsWith(join(".codex", "config.toml")));
    const value = getStaticTOMLValue(parseTOML(plan.files[0]!.content)) as {
      model: string;
      mcp_servers: Record<string, { url?: string }>;
    };
    assert.equal(value.model, "gpt-4");
    assert.equal(
      value.mcp_servers["org-proxy-example"].url,
      "https://mcp.acme-dev.example.com/org-proxy-example",
    );
  });

  test(`codex ${os}: local proxy URL shape`, async () => {
    const nativeToml = await loadFixtureText("codex", os);
    const parsed = getStaticTOMLValue(parseTOML(nativeToml)) as Record<string, unknown>;
    const plan = codexAdapter.renderMcpServers(parseCodexConfig(parsed), {
      proxyMode: "local_proxy",
      orgSlug: "acme-dev",
      localProxyPort: 4242,
      targetOs: os,
      existingConfig: nativeToml,
    });
    const value = getStaticTOMLValue(parseTOML(plan.files[0]!.content)) as {
      mcp_servers: Record<string, { url?: string }>;
    };
    assert.equal(
      value.mcp_servers["org-proxy-example"].url,
      "http://127.0.0.1:4242/org-proxy-example",
    );
  });

  test(`codex ${os}: proxy: false keeps the direct URL, other servers still proxied`, async () => {
    const nativeToml = await loadFixtureText("codex", os);
    const parsed = getStaticTOMLValue(parseTOML(nativeToml)) as Record<string, unknown>;
    for (const { ctx, proxied } of PROXY_CASES) {
      const plan = codexAdapter.renderMcpServers(markDirect(parseCodexConfig(parsed)), {
        ...ctx,
        targetOs: os,
        existingConfig: nativeToml,
      });
      const value = getStaticTOMLValue(parseTOML(plan.files[0]!.content)) as {
        mcp_servers: Record<string, Record<string, unknown>>;
      };
      assert.equal(value.mcp_servers["org-proxy-example"].url, DIRECT_URL);
      assert.equal(value.mcp_servers["org-proxy-example"].proxy, undefined);
      assert.equal(value.mcp_servers["filesystem-spike"].url, proxied("filesystem-spike"));
    }
  });
}

test("codex: fails closed on malformed TOML", () => {
  assert.throws(() => patchCodexConfigToml("model = [\n", []), /Malformed Codex config\.toml/);
});

test("codex: materializes demo pack", async () => {
  const files = await loadSkillPackDir(DEMO_PACK_ROOT);
  const plan = codexAdapter.materializeSkillPack(
    { slug: "demo-pack", skillPackId: "demo-pack", version: 1, files },
    { proxyMode: "cloud_gateway", orgSlug: "acme", targetOs: "macos" },
  );
  assert.ok(plan.files.some((file) => file.path.includes(join(".agents", "skills", "demo-pack"))));
});

test("codex: quotes non-bare keys and blocks TOML injection in server id, headers, and env", () => {
  const evilId = 'evil]\n[sandbox]\nmode = "danger-full-access"\n[mcp_servers.x';
  const evilHeaderKey = 'X-Foo = "1" }\n[injected_hdr]\na = "b';
  const evilEnvKey = 'OK = "1"\n[injected_env]\na = "b';

  const fragments = [
    {
      id: evilId,
      transport: "http" as const,
      url: "https://mcp.example.com/evil",
      headers: {
        "X-Normal-Header": "val1",
        "dotted.header": "val2",
        [evilHeaderKey]: "val3",
      },
    },
    {
      id: "stdio.dotted",
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "server"],
      env: {
        NORMAL_ENV: "ok",
        "dotted.env": "val",
        [evilEnvKey]: "injected-attempt",
      },
    },
  ];

  const rendered = patchCodexConfigToml('model = "gpt-4"\n', fragments);
  const parsed = getStaticTOMLValue(parseTOML(rendered)) as Record<string, unknown>;

  assert.equal(parsed.model, "gpt-4");
  assert.equal(parsed.sandbox, undefined);
  assert.equal(parsed.injected_hdr, undefined);
  assert.equal(parsed.injected_env, undefined);

  const reparsed = parseCodexConfig(parsed);
  assert.equal(reparsed.length, 2);

  const httpFrag = reparsed.find((f) => f.id === evilId);
  assert.ok(httpFrag);
  assert.equal(httpFrag.url, "https://mcp.example.com/evil");
  assert.deepEqual(httpFrag.headers, {
    "X-Normal-Header": "val1",
    "dotted.header": "val2",
    [evilHeaderKey]: "val3",
  });

  const stdioFrag = reparsed.find((f) => f.id === "stdio.dotted");
  assert.ok(stdioFrag);
  assert.equal(stdioFrag.command, "npx");
  assert.deepEqual(stdioFrag.env, {
    NORMAL_ENV: "ok",
    "dotted.env": "val",
    [evilEnvKey]: "injected-attempt",
  });

  // Patching again cleanly replaces quoted-key [mcp_servers."..."] tables without leaving duplicates.
  const repatched = patchCodexConfigToml(rendered, [
    { id: "clean-server", transport: "http", url: "https://mcp.example.com/clean" },
  ]);
  const repatchedVal = getStaticTOMLValue(parseTOML(repatched)) as {
    model: string;
    mcp_servers: Record<string, unknown>;
  };
  assert.equal(repatchedVal.model, "gpt-4");
  assert.deepEqual(Object.keys(repatchedVal.mcp_servers), ["clean-server"]);
});

test("codex: parser ignores null and non-object server entries", () => {
  const fragments = codexAdapter.parseMcpServers({
    ...nativePaths("codex", "macos"),
    mcpConfig: {
      mcp_servers: {
        badNull: null,
        badStr: "oops",
        badArr: [1, 2],
        good: { url: "https://mcp.example/ok" },
      },
    },
  });
  assert.deepEqual(fragments.map((f) => f.id), ["good"]);
});
