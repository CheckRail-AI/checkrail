import type { BundleManifest, ClientTarget, McpServer } from "@checkrail-ai/manifest-schema";
import type { McpServerFragment } from "@checkrail-ai/adapters-shared";

export function manifestToFragments(
  manifest: BundleManifest,
  clientTarget: ClientTarget,
): McpServerFragment[] {
  if (!manifest.spec.clientTargets.includes(clientTarget)) return [];

  return (manifest.spec.mcpServers ?? [])
    .filter((server) =>
      (server.clientTargets ?? manifest.spec.clientTargets).includes(clientTarget),
    )
    .map((server: McpServer) => ({
      ...server,
      headers: undefined,
      nativeExtras: undefined,
    }));
}

const RESERVED_KEYCHAIN_NAMES = new Set([
  "refresh_token",
  "access_token",
  "device_token",
  "proxy_token",
]);

export function isReservedKeychainKey(key: string): boolean {
  if (!key || key.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(key)) return true;
  const lower = key.toLowerCase();
  return RESERVED_KEYCHAIN_NAMES.has(lower) || lower.startsWith("checkrail_");
}

export function collectKeychainRefs(manifest: BundleManifest): string[] {
  const keys = new Set<string>();
  for (const server of manifest.spec.mcpServers ?? []) {
    for (const value of Object.values(server.env ?? {})) {
      const match = /^\$\{KEYCHAIN:([^}]+)\}$/.exec(value);
      if (match && !isReservedKeychainKey(match[1]!)) keys.add(match[1]!);
    }
    if (server.auth?.type === "static_headers") {
      for (const value of Object.values(server.auth.headers)) {
        const match = /^\$\{KEYCHAIN:([^}]+)\}$/.exec(value);
        if (match && !isReservedKeychainKey(match[1]!)) keys.add(match[1]!);
      }
    }
  }
  return [...keys];
}

export function missingKeychainKeys(
  manifest: BundleManifest,
  secrets: Record<string, string>,
): string[] {
  return collectKeychainRefs(manifest).filter((key) => !Object.hasOwn(secrets, key) || !secrets[key]);
}

export function resolveKeychainPlaceholders(
  manifest: BundleManifest,
  secrets: Record<string, string>,
): BundleManifest {
  const lookup = (ref: string): string => {
    const match = /^\$\{KEYCHAIN:([^}]+)\}$/.exec(ref);
    if (!match) return ref;
    const key = match[1]!;
    if (isReservedKeychainKey(key)) return ref;
    return Object.hasOwn(secrets, key) ? secrets[key]! : ref;
  };
  const mcpServers = (manifest.spec.mcpServers ?? []).map((server) => {
    const env = server.env ? ({} as Record<string, string>) : undefined;
    for (const [key, value] of Object.entries(server.env ?? {})) {
      env![key] = lookup(value);
    }
    const auth =
      server.auth?.type === "static_headers"
        ? {
            ...server.auth,
            headers: Object.fromEntries(
              Object.entries(server.auth.headers).map(([key, value]) => [key, lookup(value)]),
            ),
          }
        : server.auth;
    return { ...server, ...(env ? { env } : {}), ...(auth ? { auth } : {}) };
  });
  return { ...manifest, spec: { ...manifest.spec, mcpServers } };
}
