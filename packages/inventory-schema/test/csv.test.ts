import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell, csvRow } from "../src/csv.js";
import { inventorySnapshotToCsv } from "../src/index.js";

test("csvCell neutralizes formula injection", () => {
  assert.equal(csvCell("=cmd|'/c calc'!A0"), "'=cmd|'/c calc'!A0");
  const hyper = csvCell('+HYPERLINK("evil")');
  assert.ok(hyper.includes("'") && hyper.includes("+HYPERLINK"));
});

test("csvCell quotes commas and embedded quotes", () => {
  assert.equal(csvCell('say "hello"'), '"say ""hello"""');
  assert.equal(csvCell("a,b"), '"a,b"');
});

test("inventorySnapshotToCsv escapes attacker-controlled MCP names", () => {
  const csv = inventorySnapshotToCsv({
    deviceId: "dev_1",
    capturedAt: new Date().toISOString(),
    agentVersion: "0.1.0",
    clientTargets: {
      cursor: {
        sources: [
          {
            sourceId: "abc123",
            scope: "user_global",
            clientDetected: true,
            supportStatus: "supported",
            policyStatus: "unknown",
            mcpServers: [
              {
                name: "=cmd|'/c calc'!A0",
                transport: "stdio",
                proxyRouted: false,
                secretConfigured: true,
              },
            ],
            skillPacks: [],
          },
        ],
      },
    },
    drift: [{ type: "local_mcp_not_in_catalog", mcpName: "+evil()" }],
  });
  assert.match(csv, /'=cmd/);
  assert.match(csv, /'\+evil/);
});
