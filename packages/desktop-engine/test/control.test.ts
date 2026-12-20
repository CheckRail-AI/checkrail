import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

async function startEngine() {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", join(packageRoot, "bin", "desktop-engine.mjs")],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  let buffered = "";
  const responses: unknown[] = [];
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline < 0) break;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  async function waitForResponses(count: number) {
    while (responses.length < count) {
      await Promise.race([
        once(child.stdout, "data"),
        once(child, "exit").then(([code]) => {
          throw new Error(`desktop engine exited before responding (${String(code)})`);
        }),
      ]);
    }
    return responses;
  }

  return { child, responses, waitForResponses };
}

test("control protocol correlates health and structured request errors", async () => {
  const { child, waitForResponses } = await startEngine();
  try {
    child.stdin.write('{"id":"health-1","command":"health"}\n');
    child.stdin.write("{not json}\n");
    child.stdin.write('{"id":"bad-1","command":7}\n');
    child.stdin.write('{"id":"unknown-1","command":"explode"}\n');

    const responses = await waitForResponses(4);
    assert.deepEqual(responses[0], {
      id: "health-1",
      ok: true,
      result: { status: "ok" },
    });
    assert.deepEqual(responses[1], {
      id: null,
      ok: false,
      error: { code: "invalid_json", message: "Malformed JSON request" },
    });
    assert.deepEqual(responses[2], {
      id: "bad-1",
      ok: false,
      error: { code: "invalid_request", message: "Request requires id and command" },
    });
    assert.deepEqual(responses[3], {
      id: "unknown-1",
      ok: false,
      error: { code: "unknown_command", message: 'Unknown command "explode"' },
    });
    assert.equal(child.exitCode, null);

    child.stdin.write('{"id":"stop-1","command":"shutdown"}\n');
    const shutdown = await waitForResponses(5);
    assert.deepEqual(shutdown[4], {
      id: "stop-1",
      ok: true,
      result: { shuttingDown: true },
    });
    await once(child, "exit");
  } finally {
    if (child.exitCode === null) child.kill();
  }
});
