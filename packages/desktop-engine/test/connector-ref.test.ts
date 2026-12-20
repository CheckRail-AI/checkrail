import { test } from "node:test";
import assert from "node:assert/strict";
import { codexAdapter } from "@checkrail-ai/adapters-codex";
import { cursorAdapter } from "@checkrail-ai/adapters-cursor";
import { readStoredManifest, resolveConnectorRefs, type ConnectorDefinition } from "@checkrail-ai/manifest-schema";
import { manifestToFragments } from "../src/fragments.js";

// ADR-0022: a connectorRef is resolved by sync before rendering, so a Bundle that
// references a connector writes exactly what the same server defined inline writes.
const github: ConnectorDefinition = {
  slug: "github",
  name: "GitHub",
  transport: "http",
  url: "https://api.githubcopilot.com/mcp/",
  auth: { type: "oauth", scopes: ["repo"] },
};
const stored = (entry: unknown) =>
  readStoredManifest(
    { apiVersion: "checkrail/v1", kind: "Bundle", metadata: { name: "b" }, spec: { clientTargets: ["cursor", "codex"], mcpServers: [entry] } },
    "test",
  );
const byRef = resolveConnectorRefs(stored({ connectorRef: "github" }), new Map([["github", github]])).manifest;
const inline = stored({ id: "github", displayName: "GitHub", transport: "http", url: github.url, auth: github.auth }) as typeof byRef;

for (const os of ["macos", "windows"] as const) {
  for (const [target, adapter] of [["cursor", cursorAdapter], ["codex", codexAdapter]] as const) {
    test(`${target} ${os}: a resolved connectorRef renders like the inline server, through the proxy`, () => {
      const ctx = { proxyMode: "cloud_gateway" as const, orgSlug: "acme", gatewayBaseUrl: "https://mcp.acme.example.com", targetOs: os };
      const fromRef = adapter.renderMcpServers(manifestToFragments(byRef, target), ctx);
      const fromInline = adapter.renderMcpServers(manifestToFragments(inline, target), ctx);
      assert.deepEqual(fromRef, fromInline);
      const content = fromRef.files[0]!.content;
      assert.ok(content.includes("https://mcp.acme.example.com"), "rendered through the gateway");
      assert.ok(!content.includes("api.githubcopilot.com"), "never the upstream address (ADR-0005)");
    });
  }
}
