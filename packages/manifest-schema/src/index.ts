import Ajv2020 from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import { parse as parseYamlSource } from "yaml";
import type { ClientTarget } from "./client-targets.js";
import bundleSchema from "../schema/bundle.schema.json" with { type: "json" };
import skillPackRefSchema from "../schema/skill-pack-ref.schema.json" with { type: "json" };

export { CLIENT_TARGET_IDS, type ClientTarget } from "./client-targets.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type McpTransport = "stdio" | "sse" | "http";

export type UpstreamAuth =
  | { type: "none" }
  | { type: "oauth"; scopes?: string[] }
  | { type: "static_headers"; headers: Record<string, string> }
  | { type: "client_credentials"; scopes?: string[] };

export interface McpServer {
  id: string;
  displayName?: string;
  transport: McpTransport;
  /** Defaults at runtime to the bundle spec.clientTargets. */
  clientTargets?: ClientTarget[];
  command?: string;
  args?: string[];
  url?: string;
  /**
   * false = render the direct upstream URL, bypassing the cloud gateway / local
   * proxy (no usage metering or policy). Remote transports only; default true.
   */
  proxy?: boolean;
  env?: Record<string, string>;
  /** Remote upstream authentication. Omitted remote auth is normalized to none. */
  auth?: UpstreamAuth;
}

/**
 * A Bundle entry that points at an org-level remote MCP server (a Connector,
 * ADR-0022) instead of defining one inline. Only stored manifests carry these:
 * sync resolves them with {@link resolveConnectorRefs} before anything renders,
 * so adapters never see a reference.
 */
export interface ConnectorRef {
  connectorRef: string;
  displayName?: string;
  clientTargets?: ClientTarget[];
}

export type McpServerEntry = McpServer | ConnectorRef;

export function isConnectorRef(entry: McpServerEntry): entry is ConnectorRef {
  return typeof (entry as ConnectorRef).connectorRef === "string";
}

/** The server id an entry is known by: its own id, or the connector's slug. */
export function entryId(entry: McpServerEntry): string {
  return isConnectorRef(entry) ? entry.connectorRef : entry.id;
}

export interface SkillPackRef {
  skillPackId: string;
  /** Pinned SkillPackVersion number */
  version: number;
  /** Defaults to the bundle spec.clientTargets */
  clientTargets?: ClientTarget[];
}

export interface BundleManifest {
  apiVersion: "checkrail/v1";
  kind: "Bundle";
  metadata: {
    name: string;
    displayName?: string;
    description?: string;
  };
  spec: {
    clientTargets: ClientTarget[];
    mcpServers?: McpServer[];
    skillPackRefs?: SkillPackRef[];
  };
}

/** A Bundle manifest as stored: server entries may be connector references. */
export interface StoredBundleManifest extends Omit<BundleManifest, "spec"> {
  spec: Omit<BundleManifest["spec"], "mcpServers"> & { mcpServers?: McpServerEntry[] };
}

/** What a Connector contributes to a resolved manifest: always remote, always proxied. */
export interface ConnectorDefinition {
  slug: string;
  name?: string;
  transport: "http" | "sse";
  url: string;
  auth:
    | { type: "none" }
    | { type: "oauth"; scopes?: string[] }
    | { type: "static_headers"; headerNames?: string[] }
    | { type: "client_credentials"; scopes?: string[] };
}

/** The manifest server a connector stands for: remote, proxied, never device-only. */
export function connectorServer(connector: ConnectorDefinition, clientTargets?: ClientTarget[]): McpServer {
  return {
    id: connector.slug,
    ...(connector.name ? { displayName: connector.name } : {}),
    transport: connector.transport,
    url: connector.url,
    auth: connector.auth.type === "static_headers" ? { type: "static_headers", headers: {} } : connector.auth,
    ...(clientTargets ? { clientTargets } : {}),
  };
}

/**
 * Replace connector references with the connectors' definitions (ADR-0022 §3).
 * A reference to a connector that is not in `connectors` (missing, or not
 * enabled any more) is dropped and reported: disabling a connector removes it
 * from Devices at their next sync without a new BundleVersion. An inline remote
 * server whose id is a `disabled` connector's slug is dropped too: one slug is
 * one definition, so turning the connector off turns the server off.
 */
export function resolveConnectorRefs(
  manifest: StoredBundleManifest,
  connectors: ReadonlyMap<string, ConnectorDefinition>,
  disabled: ReadonlySet<string> = new Set(),
): { manifest: BundleManifest; dropped: string[] } {
  const dropped: string[] = [];
  const mcpServers: McpServer[] = [];
  for (const entry of manifest.spec.mcpServers ?? []) {
    if (!isConnectorRef(entry)) {
      if (entry.transport !== "stdio" && disabled.has(entry.id)) dropped.push(entry.id);
      else mcpServers.push(entry);
      continue;
    }
    const connector = connectors.get(entry.connectorRef);
    if (!connector) {
      dropped.push(entry.connectorRef);
      continue;
    }
    mcpServers.push(connectorServer({ ...connector, name: entry.displayName ?? connector.name }, entry.clientTargets));
  }
  return { manifest: { ...manifest, spec: { ...manifest.spec, mcpServers } }, dropped };
}

export type SkillPackVersionStatus =
  | "draft"
  | "pending_security"
  | "approved"
  | "published"
  | "rejected";

export type SkillPackResolverStatus = SkillPackVersionStatus | "archived" | null;

/**
 * Rich resolver result (ADR-0016): the skill name the version provides and the
 * skill names it invokes, so validation can check the bundle closes over them.
 */
export interface SkillPackResolverInfo {
  status: SkillPackResolverStatus;
  /** Catalog slug of the pack (refs may use the pack id instead). */
  slug?: string | null;
  skillName?: string | null;
  dependencies?: string[];
}

export type SkillPackResolverResult = SkillPackResolverStatus | SkillPackResolverInfo;

/**
 * Resolves a skillPackRef against the Organization catalog.
 * Return the version's review status, `"archived"` when the SkillPack is archived,
 * or null when the pack/version does not exist in the org. A resolver may instead
 * return a {@link SkillPackResolverInfo} to enable dependency-closure validation.
 */
export type SkillPackResolver = (
  skillPackId: string,
  version: number,
) => SkillPackResolverResult | Promise<SkillPackResolverResult>;

export type IssueCode =
  | "manifest_too_large"
  | "parse_error"
  | "unsupported_api_version"
  | "schema"
  | "inline_skills_removed"
  | "duplicate_mcp_server_id"
  | "reserved_mcp_server_id"
  | "forbidden_header"
  | "raw_secret"
  | "skill_pack_not_found"
  | "skill_pack_not_published"
  | "skill_pack_archived"
  | "skill_pack_dependency_missing"
  | "connector_not_found"
  | "connector_not_enabled"
  | "connector_slug_taken";

export interface ValidationIssue {
  code: IssueCode;
  /** JSON pointer-ish path into the manifest, e.g. /spec/mcpServers/0/url */
  path: string;
  message: string;
  /** `skill_pack_dependency_missing` only: the skill name to add. */
  dependency?: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  /** Present only when the manifest parsed and passed structural validation */
  manifest?: StoredBundleManifest;
}

export {
  mergeBundleManifests,
  type BundleAssignmentInput,
  type MergeResult,
} from "./merge.js";

export interface ValidateOptions {
  /**
   * When provided, each spec.skillPackRefs[] entry must resolve to a
   * *published* SkillPackVersion. Without a resolver, ref resolution is
   * skipped (structural validation only).
   */
  skillPackResolver?: SkillPackResolver;
  /**
   * Draft-time validation: accept refs to SkillPackVersions that exist but are not
   * published yet (draft / pending_security / approved / rejected). Submitting the
   * Bundle reviews them together with it, and publishing the Bundle requires them
   * published — so nothing unpublished ever reaches a Device. Publish-time callers
   * must leave this off.
   */
  allowUnpublishedSkillPacks?: boolean;
  /**
   * When provided, each `connectorRef` must name a connector of the
   * Organization, and an inline remote server must not reuse a connector's slug
   * (ADR-0022 §3). Return the connector's status, or null when there is none.
   */
  connectorResolver?: (slug: string) => ConnectorStatus | null | Promise<ConnectorStatus | null>;
  /** Draft-time validation: accept references to connectors that are not enabled yet. */
  allowUnenabledConnectors?: boolean;
}

export type ConnectorStatus = "draft" | "in_review" | "enabled" | "disabled";

/** Manifest YAML size cap — MCP config only; skill bytes live in blob storage. */
export const MAX_MANIFEST_BYTES = 128 * 1024;

/** The only manifest schema id this build reads or writes (ADR-0017). */
export const MANIFEST_API_VERSION = "checkrail/v1";
/** CheckRail's own MCP server on the Org endpoint (ADR-0023); Bundles and Connectors may not take it. */
export const RESERVED_MCP_SERVER_ID = "checkrail";
/** SkillPack reads in usage records (ADR-0032). Not a server: no Bundle server or Connector may take the id. */
export const SKILL_PACKS_SERVER_ID = "skillpacks";

/**
 * A stored manifest carries a schema id this build does not read — typically
 * `ai-gov/v1`, written before the ADR-0017 rename. There is no migration.
 */
export class UnsupportedManifestVersionError extends Error {
  readonly apiVersion: unknown;

  constructor(apiVersion: unknown, source: string) {
    super(unsupportedApiVersionMessage(apiVersion, source));
    this.name = "UnsupportedManifestVersionError";
    this.apiVersion = apiVersion;
  }
}

function unsupportedApiVersionMessage(apiVersion: unknown, source = "manifest"): string {
  const message = `${source} has apiVersion ${JSON.stringify(apiVersion) ?? "undefined"}; only "${MANIFEST_API_VERSION}" is supported`;
  return apiVersion === "ai-gov/v1"
    ? `${message}. "ai-gov/v1" was renamed with no migration (ADR-0017) — reset dev data, see docs/self-hosting.md`
    : message;
}

/**
 * Narrow a manifest read back from storage (e.g. a BundleVersion row), throwing
 * {@link UnsupportedManifestVersionError} rather than letting an unrecognised
 * schema id flow into sync, merge or the gateway.
 */
export function readStoredManifest(value: unknown, source: string): StoredBundleManifest {
  const apiVersion = isRecord(value) ? value.apiVersion : undefined;
  if (apiVersion !== MANIFEST_API_VERSION) {
    throw new UnsupportedManifestVersionError(apiVersion, source);
  }
  return value as StoredBundleManifest;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Parse a YAML or JSON manifest source string (YAML is a superset of JSON). */
export function parseManifest(source: string): unknown {
  return parseYamlSource(source);
}

// ---------------------------------------------------------------------------
// Structural validation (JSON Schema)
// ---------------------------------------------------------------------------

const ajv = new Ajv2020.default({
  allErrors: true,
  strictTypes: false,
  useDefaults: false,
});
ajv.addSchema(skillPackRefSchema);
const validateBundleSchema = ajv.compile(bundleSchema);

function formatAjvError(err: ErrorObject): ValidationIssue | null {
  const path = err.instancePath || "/";

  // spec.skills is rejected with a dedicated issue; drop the generic error.
  if (path === "/spec/skills" || path.startsWith("/spec/skills/")) return null;

  // `if` keyword failures are noise — the paired `then` errors carry meaning.
  if (err.keyword === "if") return null;

  if (err.keyword === "const" && path.endsWith("/proxy")) {
    return {
      code: "schema",
      path,
      message:
        "proxy: false is only allowed for http/sse servers — stdio servers always run through the managed proxy",
    };
  }

  // Boolean `false` subschemas (forbidden fields) produce a cryptic message.
  if (err.message === "boolean schema is false") {
    const field = path.split("/").pop();
    return {
      code: "schema",
      path,
      message: `"${field}" is not allowed here (check transport: stdio requires command, sse/http require url)`,
    };
  }

  return { code: "schema", path, message: err.message ?? "invalid" };
}

// ---------------------------------------------------------------------------
// Semantic validation
// ---------------------------------------------------------------------------

// High-confidence raw credential patterns. env values are already restricted
// to ${KEYCHAIN:...} by the schema; this catches secrets pasted anywhere else
// (args, urls, descriptions). Exported for AI Assist redaction (ADR-0013).
export const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/, // OpenAI / Stripe style
  /\bghp_[A-Za-z0-9]{20,}\b/, // GitHub PAT (classic)
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, // GitHub PAT (fine-grained)
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bxox[abpos]-[A-Za-z0-9-]{10,}\b/, // Slack tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** True when the string matches a high-confidence raw credential pattern. */
export function looksLikeRawSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function scanForSecrets(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (typeof value === "string") {
    if (looksLikeRawSecret(value)) {
      issues.push({
        code: "raw_secret",
        path,
        message:
          "value looks like a raw credential — secrets must live in the device keychain and be referenced as ${KEYCHAIN:key_id} (ADR-0003)",
      });
      return;
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => scanForSecrets(item, `${path}/${i}`, issues));
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      scanForSecrets(child, `${path}/${key}`, issues);
    }
  }
}

/** Hop-by-hop and framing headers that must not be overridden via static_headers auth. */
const FORBIDDEN_AUTH_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Validate an `checkrail/v1` Bundle manifest.
 *
 * Accepts raw YAML/JSON source (preferred — enables the size check) or an
 * already-parsed document.
 */
export async function validateBundle(
  input: string | unknown,
  options: ValidateOptions = {},
): Promise<ValidationResult> {
  const issues: ValidationIssue[] = [];

  // 1. Size cap (raw source only)
  let doc: unknown;
  if (typeof input === "string") {
    if (Buffer.byteLength(input, "utf8") > MAX_MANIFEST_BYTES) {
      issues.push({
        code: "manifest_too_large",
        path: "/",
        message: `manifest is larger than ${MAX_MANIFEST_BYTES / 1024}KB — MCP config only; skill bytes belong in SkillPack blob storage`,
      });
      return { valid: false, issues };
    }
    try {
      doc = parseManifest(input);
    } catch (err) {
      issues.push({
        code: "parse_error",
        path: "/",
        message: `failed to parse manifest: ${err instanceof Error ? err.message : String(err)}`,
      });
      return { valid: false, issues };
    }
  } else {
    doc = input;
  }

  // 2. Schema id — an old id gets one clear issue instead of a pile of schema errors
  if (isRecord(doc) && "apiVersion" in doc && doc.apiVersion !== MANIFEST_API_VERSION) {
    issues.push({
      code: "unsupported_api_version",
      path: "/apiVersion",
      message: unsupportedApiVersionMessage(doc.apiVersion),
    });
    return { valid: false, issues };
  }

  // 3. Removed v1 feature: inline skills (skills[].content)
  if (isRecord(doc) && isRecord(doc.spec) && "skills" in doc.spec) {
    issues.push({
      code: "inline_skills_removed",
      path: "/spec/skills",
      message:
        "spec.skills (inline skill content) was removed from checkrail/v1 — publish a SkillPack and reference it via spec.skillPackRefs (task 11)",
    });
  }

  // 4. JSON Schema
  if (!validateBundleSchema(doc)) {
    for (const err of validateBundleSchema.errors ?? []) {
      const issue = formatAjvError(err);
      if (issue) issues.push(issue);
    }
  }
  if (issues.length > 0) {
    return { valid: false, issues };
  }

  const parsedManifest = doc as StoredBundleManifest;
  const manifest: StoredBundleManifest = {
    ...parsedManifest,
    spec: {
      ...parsedManifest.spec,
      mcpServers: parsedManifest.spec.mcpServers?.map((server) =>
        isConnectorRef(server) || server.transport === "stdio" || server.auth
          ? server
          : { ...server, auth: { type: "none" } },
      ),
    },
  };

  // 5. Unique mcpServers[].id (a connectorRef is known by the connector's slug)
  const seenIds = new Map<string, number>();
  (manifest.spec.mcpServers ?? []).forEach((server, i) => {
    const id = entryId(server);
    // ADR-0023: the Org endpoint serves CheckRail's own tools as `checkrail`. The seeded CheckRail
    // Admins bundle keeps the id for its direct (`proxy: false`) entry, which the Org endpoint skips.
    if (id === SKILL_PACKS_SERVER_ID || (id === RESERVED_MCP_SERVER_ID && (isConnectorRef(server) || server.proxy !== false))) {
      issues.push({
        code: "reserved_mcp_server_id",
        path: `/spec/mcpServers/${i}/${isConnectorRef(server) ? "connectorRef" : "id"}`,
        message: `"${id}" is reserved for CheckRail; pick another id`,
      });
    }
    const firstIndex = seenIds.get(id);
    if (firstIndex !== undefined) {
      issues.push({
        code: "duplicate_mcp_server_id",
        path: `/spec/mcpServers/${i}/${isConnectorRef(server) ? "connectorRef" : "id"}`,
        message: `duplicate mcpServers id "${id}" (first used at /spec/mcpServers/${firstIndex})`,
      });
    } else {
      seenIds.set(id, i);
    }
  });

  // 5b. Connectors (ADR-0022 §3): a reference must name one; an inline remote
  // server must not reuse a connector's slug, so one slug means one definition.
  if (options.connectorResolver) {
    const servers = manifest.spec.mcpServers ?? [];
    for (let i = 0; i < servers.length; i++) {
      const server = servers[i]!;
      if (isConnectorRef(server)) {
        const status = await options.connectorResolver(server.connectorRef);
        if (status === null) {
          issues.push({
            code: "connector_not_found",
            path: `/spec/mcpServers/${i}/connectorRef`,
            message: `connector "${server.connectorRef}" does not exist in this organization`,
          });
        } else if (status === "disabled" || (status !== "enabled" && !options.allowUnenabledConnectors)) {
          issues.push({
            code: "connector_not_enabled",
            path: `/spec/mcpServers/${i}/connectorRef`,
            message: `connector "${server.connectorRef}" is ${status.replace("_", " ")} — only enabled connectors can be published in a Bundle`,
          });
        }
      } else if (server.transport !== "stdio" && (await options.connectorResolver(server.id)) !== null) {
        issues.push({
          code: "connector_slug_taken",
          path: `/spec/mcpServers/${i}/id`,
          message: `"${server.id}" is a connector in this organization — reference it with connectorRef: ${server.id} instead of defining it inline`,
        });
      }
    }
  }

  // 5c. Reject forbidden hop-by-hop / Host headers in static_headers auth
  (manifest.spec.mcpServers ?? []).forEach((server, i) => {
    if (isConnectorRef(server) || server.auth?.type !== "static_headers") return;
    for (const headerName of Object.keys(server.auth.headers)) {
      if (FORBIDDEN_AUTH_HEADERS.has(headerName.toLowerCase())) {
        issues.push({
          code: "forbidden_header",
          path: `/spec/mcpServers/${i}/auth/headers/${headerName}`,
          message: `header "${headerName}" is a forbidden hop-by-hop or host header and cannot be set in static_headers`,
        });
      }
    }
  });

  // 6. No raw secrets anywhere in the manifest
  scanForSecrets(manifest, "", issues);

  // 7. Each skillPackRef must resolve to a published SkillPackVersion
  if (options.skillPackResolver) {
    const refs = manifest.spec.skillPackRefs ?? [];
    const infos: SkillPackResolverInfo[] = [];
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i];
      const resolved = await options.skillPackResolver(ref.skillPackId, ref.version);
      const info: SkillPackResolverInfo =
        resolved !== null && typeof resolved === "object" ? resolved : { status: resolved };
      infos.push(info);
      const status = info.status;
      if (status === null || status === undefined) {
        issues.push({
          code: "skill_pack_not_found",
          path: `/spec/skillPackRefs/${i}`,
          message: `SkillPack "${ref.skillPackId}" version ${ref.version} not found in this organization's catalog`,
        });
      } else if (status === "archived") {
        issues.push({
          code: "skill_pack_archived",
          path: `/spec/skillPackRefs/${i}`,
          message: `SkillPack "${ref.skillPackId}" is archived — restore it before referencing in a Bundle`,
        });
      } else if (status !== "published" && !options.allowUnpublishedSkillPacks) {
        issues.push({
          code: "skill_pack_not_published",
          path: `/spec/skillPackRefs/${i}`,
          message: `SkillPack "${ref.skillPackId}" version ${ref.version} is "${status}" — only published SkillPackVersions may be referenced by a Bundle`,
        });
      }
    }

    // 7. Dependency closure (ADR-0016): every skill a referenced version invokes must be
    // provided — by slug or skill name — by another skillPackRef in this manifest.
    // ponytail: clientTargets per ref are not cross-checked; a dependency present on
    // fewer targets than its dependent is accepted. Upgrade: compare target sets here.
    const provided = new Set<string>();
    refs.forEach((ref, i) => {
      provided.add(ref.skillPackId);
      if (infos[i].slug) provided.add(infos[i].slug!);
      if (infos[i].skillName) provided.add(infos[i].skillName!);
    });
    refs.forEach((ref, i) => {
      for (const dep of infos[i].dependencies ?? []) {
        if (provided.has(dep)) continue;
        issues.push({
          code: "skill_pack_dependency_missing",
          path: `/spec/skillPackRefs/${i}`,
          dependency: dep,
          message: `SkillPack "${ref.skillPackId}" version ${ref.version} invokes skill "${dep}", which no skillPackRef in this Bundle provides — add a ref to the "${dep}" SkillPack`,
        });
      }
    });
  }

  return issues.length === 0
    ? { valid: true, issues, manifest }
    : { valid: false, issues, manifest };
}
