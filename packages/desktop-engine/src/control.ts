import { createInterface } from "node:readline";
import { applyDesktop, type DesktopApplyInput } from "./apply.js";
import { scanDesktop, type ScanInput } from "./scan.js";

export type RequestId = string | number;

export interface ControlRequest {
  id: RequestId;
  command: "health" | "scan" | "apply" | "shutdown";
  params?: Record<string, unknown>;
}

export type ControlResponse =
  | { id: RequestId | null; ok: true; result: unknown }
  | {
      id: RequestId | null;
      ok: false;
      error: { code: string; message: string };
    };

function writeResponse(response: ControlResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function requestError(
  id: RequestId | null,
  code: string,
  message: string,
): ControlResponse {
  return { id, ok: false, error: { code, message } };
}

function requestId(value: unknown): RequestId | null {
  if (!value || typeof value !== "object") return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

export async function runControlServer(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of lines) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      writeResponse(requestError(null, "invalid_json", "Malformed JSON request"));
      continue;
    }

    const id = requestId(value);
    if (
      id === null ||
      !value ||
      typeof value !== "object" ||
      typeof (value as { command?: unknown }).command !== "string"
    ) {
      writeResponse(requestError(id, "invalid_request", "Request requires id and command"));
      continue;
    }

    const request = value as ControlRequest;
    const params = request.params ?? {};
    try {
      switch (request.command) {
        case "health":
          writeResponse({ id, ok: true, result: { status: "ok" } });
          break;
        case "scan":
          writeResponse({ id, ok: true, result: await scanDesktop(params as unknown as ScanInput) });
          break;
        case "apply":
          writeResponse({
            id,
            ok: true,
            result: await applyDesktop(params as unknown as DesktopApplyInput),
          });
          break;
        case "shutdown":
          writeResponse({ id, ok: true, result: { shuttingDown: true } });
          lines.close();
          process.stdin.pause();
          return;
        default:
          writeResponse(
            requestError(id, "unknown_command", `Unknown command "${String(request.command)}"`),
          );
      }
    } catch (error) {
      writeResponse(
        requestError(id, "command_failed", error instanceof Error ? error.message : String(error)),
      );
    }
  }
}
