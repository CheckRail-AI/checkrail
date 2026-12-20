import type { KeyObject } from "node:crypto";
import { env } from "../env.js";
import { importMcpSigningKey, publicJwk } from "./mcp-oauth.js";

type SigningKey = KeyObject | CryptoKey;

let testKey: SigningKey | null = null;
let configuredKey: Promise<SigningKey> | null = null;

export function setMcpSigningKeyForTests(key: SigningKey | null): void {
  if (process.env.NODE_ENV !== "test" && !process.execArgv.includes("--test")) {
    throw new Error("MCP signing-key injection is test-only");
  }
  testKey = key;
}

export async function getMcpSigningKey(): Promise<SigningKey> {
  if (testKey) return testKey;
  if (!env.mcpOauthPrivateKey) {
    throw new Error("MCP_OAUTH_PRIVATE_KEY is required to issue MCP access tokens");
  }
  configuredKey ??= importMcpSigningKey(env.mcpOauthPrivateKey);
  return configuredKey;
}

export async function getMcpJwks(): Promise<{ keys: Record<string, unknown>[] }> {
  return {
    keys: [await publicJwk(await getMcpSigningKey(), env.mcpOauthKid)],
  };
}
