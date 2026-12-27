import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { relative } from 'node:path'
import {
  acceptedContent,
  inputRequired,
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServerFactory,
} from '@modelcontextprotocol/server'
import { nativePaths, stableStringify } from '@checkrail-ai/adapters-shared'
import { CLIENT_TARGET_IDS, parseManifest } from '@checkrail-ai/manifest-schema'
import bundleSchema from '@checkrail-ai/manifest-schema/schema/bundle.schema.json' with { type: 'json' }
import skillPackRefSchema from '@checkrail-ai/manifest-schema/schema/skill-pack-ref.schema.json' with { type: 'json' }
import {
  calledToolName,
  evaluateToolPolicy,
  POLICY_BLOCKED_TEXT,
  type PolicyRule,
  type PolicySubject,
} from '@checkrail-ai/mcp-governance'
import { z } from 'zod'
import {
  AuthoringError,
  createBundleDraftFromManifest,
  createSkillPackVersionFromFiles,
  submitBundleForReview,
  submitSkillPackForReview,
  submittableBundleVersion,
  submittableSkillPackVersion,
  updateBundleDraft,
  validateDraftManifest,
  validOrThrow,
  type Actor,
} from '../catalog/authoring.js'
import {
  getBundleVersionDetail,
  listBundles,
  listSkillPacks,
  listSyncAssignments,
  listTeams,
} from '../catalog/queries.js'
import { searchMcpRegistry } from '../catalog/mcp-registry.js'
import { searchCatalog } from '../catalog/search.js'
import {
  getSkillPackVersionDetail,
  loadPackVersionForOrg,
  skillPackVersionDiff,
  skillPackVersionPreview,
  skillPackVersionTree,
} from '../catalog/skill-pack-versions.js'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { getUnusedMcp, getUsageSummary, loadOrgRetentionDays, parseAnalyticsWindow } from '../analytics/index.js'
import { inventorySummary, listDrift } from '../inventory/helpers.js'
import { connectorDraftInput, createConnectorDraft, submitConnectorForReview, submittableConnector } from '../lib/connector-review.js'
import { CHECKRAIL_AUTHOR_SCOPE, CHECKRAIL_MCP_SERVER_ID, CHECKRAIL_READ_SCOPE } from '../lib/mcp-oauth.js'
import { hasRole, type ProductRole } from '../middleware/session.js'
import { getReviewBrief, listReviewQueue, reviewDeepLink } from '../review/queue.js'
import { AUTHORING_GUIDE } from './authoring-guide.js'
import { BUNDLE_EXAMPLES } from './examples.js'
import {
  draftBundlePrompt,
  draftSkillPackPrompt,
  explainDriftPrompt,
  importMySetupPrompt,
  promoteObservedMcpPrompt,
  reviewBriefPrompt,
} from './prompts.js'

export { CHECKRAIL_MCP_SERVER_ID } from '../lib/mcp-oauth.js'

/** Who an Agent Client acts for. Built from a verified control-plane (or Org endpoint) token + live grant. */
export interface McpPrincipal {
  organizationId: string
  memberId: string
  productRoles: ProductRole[]
  scopes: string[]
  /** OAuth client id (`azp`) and grant id — recorded on every mutation (ADR-0014). */
  clientId: string
  grantId: string
  /** Optional grant attribution metadata for agent_client policy subjects (ADR-0021). */
  clientTarget?: string | null
  redirectUri?: string | null
  /** Forwarded by the gateway's Org endpoint (ADR-0023) rather than connected to /v1/mcp directly. */
  viaOrgEndpoint?: boolean
  /** Set when a Member API key authenticated the call (ADR-0025); `clientId` is then `api_key` and `grantId` the key id. */
  apiKeyId?: string
}

export interface ToolCall {
  toolName: string
  startedAt: Date
  durationMs: number
  status: 'ok' | 'error' | 'denied'
  errorClass?: string
  protocolEra: 'legacy' | 'modern'
  protocolVersion: string | null
}

type Scope = typeof CHECKRAIL_READ_SCOPE | typeof CHECKRAIL_AUTHOR_SCOPE

interface ToolDef {
  name: string
  title: string
  description: string
  scope: Scope
  /** Any-of; `admin` satisfies every role (see hasRole). Mirrors the REST route's gate. */
  roles: ProductRole[]
  inputSchema: z.ZodObject
  outputSchema: z.ZodObject
  handler: (args: never, principal: McpPrincipal) => Promise<object | null>
  /** Reaches outside CheckRail (e.g. the public MCP Registry). */
  openWorld?: boolean
  /** Write tools: the question put to the user before the handler runs. */
  confirm?: (args: never, principal: McpPrincipal) => Promise<string> | string
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const

const nullableString = z.string().nullable()
const versionRef = z.looseObject({ id: z.string(), version: z.number() })

const writeOutput = z.looseObject({
  status: z.enum(['created', 'updated', 'submitted', 'confirmation_required', 'cancelled', 'error']),
})

function actorFor(p: McpPrincipal): Actor {
  return {
    organizationId: p.organizationId,
    memberId: p.memberId,
    agent: { clientId: p.clientId, grantId: p.grantId, apiKeyId: p.apiKeyId },
  }
}

function parsedManifest(manifest: unknown) {
  type Shape = {
    metadata?: { name?: string }
    spec?: { mcpServers?: { id?: string; connectorRef?: string }[]; skillPackRefs?: { skillPackId: string; version: number }[] }
  }
  if (typeof manifest !== 'string') return manifest as Shape
  try {
    return parseManifest(manifest) as Shape
  } catch {
    return undefined
  }
}

// --- Legacy (2025-era) confirmation: a short-lived HMAC over grant + tool + payload. ---
// ponytail: stateless, so a token can be reused on the *same* payload within its 5-minute
// life. Confirmation is consent UX; the write boundary itself is ADR-0014 (drafts only).
const CONFIRM_TTL_MS = 5 * 60 * 1000
const confirmKey = () => createHmac('sha256', env.betterAuthSecret).update('checkrail-mcp-confirm').digest()

function confirmDigest(grantId: string, tool: string, payload: unknown, exp: number): Buffer {
  const payloadHash = createHash('sha256').update(stableStringify(payload)).digest('hex')
  return createHmac('sha256', confirmKey()).update(`${grantId}|${tool}|${payloadHash}|${exp}`).digest()
}

export function mintConfirmToken(grantId: string, tool: string, payload: unknown, now = Date.now()): string {
  const exp = now + CONFIRM_TTL_MS
  return `${exp}.${confirmDigest(grantId, tool, payload, exp).toString('base64url')}`
}

export function verifyConfirmToken(
  token: string | undefined,
  grantId: string,
  tool: string,
  payload: unknown,
  now = Date.now(),
): boolean {
  const [expRaw, sig] = token?.split('.') ?? []
  const exp = Number(expRaw)
  if (!sig || !Number.isFinite(exp) || exp < now) return false
  const expected = confirmDigest(grantId, tool, payload, exp)
  const given = Buffer.from(sig, 'base64url')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

// ponytail: output schemas pin the fields agents reason about and stay loose
// for the rest, so adding a column to a REST response never breaks a tool.
export const TOOLS: ToolDef[] = [
  {
    name: 'list_bundles',
    title: 'List bundles',
    description:
      'List Bundles in the organization with their latest version status, published version, and assignment counts.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      includeArchived: z.boolean().optional().describe('Include archived bundles (default false).'),
    }),
    outputSchema: z.looseObject({
      bundles: z.array(
        z.looseObject({
          id: z.string(),
          slug: z.string(),
          displayName: z.string(),
          description: nullableString,
          archivedAt: nullableString,
          versionCount: z.number(),
          assignmentCount: z.number(),
          latestVersion: versionRef.extend({ status: z.string() }).nullable(),
          latestPublishedVersion: versionRef.nullable(),
        }),
      ),
    }),
    handler: ({ includeArchived }: { includeArchived?: boolean }, p) =>
      listBundles(p.organizationId, includeArchived ?? false),
  },
  {
    name: 'get_bundle_version',
    title: 'Get bundle version',
    description:
      'Get one BundleVersion: its checkrail/v1 manifest, status, the previous version (diff against its manifest), and review requests.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['editor', 'security'],
    inputSchema: z.object({ bundleVersionId: z.string().min(1) }),
    outputSchema: z.looseObject({
      bundleVersion: z.looseObject({
        id: z.string(),
        bundleId: z.string(),
        version: z.number(),
        status: z.string(),
        manifest: z.unknown(),
      }),
      previousVersion: versionRef.extend({ status: z.string(), manifest: z.unknown() }).nullable(),
      reviewRequests: z.array(z.looseObject({ id: z.string(), status: z.string() })),
    }),
    handler: ({ bundleVersionId }: { bundleVersionId: string }, p) =>
      getBundleVersionDetail(p.organizationId, bundleVersionId),
  },
  {
    name: 'validate_manifest',
    title: 'Validate manifest',
    description:
      'Validate a checkrail/v1 Bundle manifest (YAML/JSON source or parsed object) against the schema and this org’s SkillPack catalog. Returns the same issues the admin UI shows. Read the checkrail://schema/checkrail-v1 resource first.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      manifest: z
        .union([z.string(), z.record(z.string(), z.unknown())])
        .describe('YAML/JSON source string (preferred) or a parsed manifest object.'),
    }),
    outputSchema: z.looseObject({
      valid: z.boolean(),
      issues: z.array(z.object({ code: z.string(), path: z.string(), message: z.string(), dependency: z.string().optional() })),
    }),
    handler: async ({ manifest }: { manifest: unknown }, p) => {
      const { valid, issues } = await validateDraftManifest(p.organizationId, manifest)
      return { valid, issues }
    },
  },
  {
    name: 'list_skill_packs',
    title: 'List SkillPacks',
    description:
      'List SkillPacks in the organization catalog with latest version, latest published version, and how many bundles reference each.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      includeArchived: z.boolean().optional().describe('Include archived SkillPacks (default false).'),
    }),
    outputSchema: z.looseObject({
      skillPacks: z.array(
        z.looseObject({
          id: z.string(),
          slug: z.string(),
          displayName: z.string(),
          description: nullableString,
          archivedAt: nullableString,
          referenceCount: z.number(),
          latestVersion: versionRef.extend({ status: z.string(), source: z.string() }).nullable(),
          latestPublishedVersion: z.number().nullable(),
        }),
      ),
    }),
    handler: ({ includeArchived }: { includeArchived?: boolean }, p) =>
      listSkillPacks(p.organizationId, includeArchived ?? false),
  },
  {
    name: 'get_skill_pack_version',
    title: 'Get SkillPack version',
    description:
      'Get one SkillPackVersion: status, dependencies, file tree, SKILL.md preview, and file diff against the previous published version.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['editor', 'security'],
    inputSchema: z.object({ skillPackVersionId: z.string().min(1) }),
    outputSchema: z.looseObject({
      skillPackVersion: z.looseObject({
        id: z.string(),
        skillPackId: z.string(),
        version: z.number(),
        status: z.string(),
        source: z.string(),
      }),
      skillPack: z.looseObject({ id: z.string(), slug: z.string(), displayName: z.string() }),
      skillName: nullableString,
      dependencies: z.array(z.looseObject({ name: z.string(), status: z.string() })),
      unresolvedMentions: z.array(z.string()),
      tree: z.array(z.looseObject({ path: z.string() })),
      skillMd: z.object({ path: z.string(), preview: z.string(), truncated: z.boolean() }).nullable(),
      diff: z.looseObject({
        previousVersion: versionRef.nullable(),
        diff: z.looseObject({
          added: z.array(z.unknown()),
          removed: z.array(z.unknown()),
          changed: z.array(z.unknown()),
        }),
      }),
    }),
    handler: async ({ skillPackVersionId }: { skillPackVersionId: string }, p) => {
      const detail = await getSkillPackVersionDetail(p.organizationId, skillPackVersionId)
      const version = detail && (await loadPackVersionForOrg(skillPackVersionId, p.organizationId))
      if (!detail || !version) return null
      const [tree, skillMd, diff] = await Promise.all([
        skillPackVersionTree(version),
        skillPackVersionPreview(version),
        skillPackVersionDiff(version),
      ])
      return {
        skillPackVersion: detail.skillPackVersion,
        skillPack: detail.skillPack,
        skillName: detail.skillName,
        dependencies: detail.dependencies,
        unresolvedMentions: detail.unresolvedMentions,
        tree: tree.entries,
        skillMd,
        diff,
      }
    },
  },
  {
    name: 'get_inventory_summary',
    title: 'Get inventory summary',
    description:
      'Device counts, devices with drift, drift counts by type, and each Device’s last inventory snapshot time.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['admin'],
    inputSchema: z.object({}),
    outputSchema: z.looseObject({
      deviceCount: z.number(),
      devicesWithDrift: z.number(),
      driftByType: z.record(z.string(), z.number()),
      devices: z.array(
        z.looseObject({
          id: z.string(),
          hostname: z.string(),
          lastSeenAt: nullableString,
          driftCount: z.number(),
          capturedAt: nullableString,
        }),
      ),
    }),
    handler: (_args: Record<string, never>, p) => inventorySummary(p.organizationId),
  },
  {
    name: 'list_teams',
    title: 'List teams',
    description: 'Teams in the organization with member counts — targeting context for assignments.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['admin'],
    inputSchema: z.object({}),
    outputSchema: z.looseObject({
      teams: z.array(z.object({ id: z.string(), name: z.string(), memberCount: z.number() })),
    }),
    handler: (_args: Record<string, never>, p) => listTeams(p.organizationId),
  },
  {
    name: 'list_assignments',
    title: 'List assignments',
    description:
      'SyncAssignments: which bundle version goes to which team (or all members), by priority — the blast radius of any bundle change. Read-only; assigning happens in the admin UI.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['admin'],
    inputSchema: z.object({}),
    outputSchema: z.looseObject({
      syncAssignments: z.array(
        z.looseObject({
          id: z.string(),
          bundleVersionId: z.string(),
          targetType: z.string(),
          targetId: nullableString,
          priority: z.number(),
          bundle: z
            .looseObject({ slug: z.string(), displayName: z.string(), version: z.number(), status: z.string() })
            .nullable(),
          team: z.object({ id: z.string(), name: z.string() }).nullable(),
        }),
      ),
    }),
    handler: (_args: Record<string, never>, p) => listSyncAssignments(p.organizationId),
  },

  // --- Task 14.C: drift, usage, review triage, search (read-only). ---
  {
    name: 'list_drift',
    title: 'List drift',
    description:
      'Every drift flag on each Device’s latest inventory snapshot, with the Device’s hostname and member. Optionally narrow to one flag type (e.g. local_mcp_not_in_catalog, org_bundle_out_of_date, secret_missing). Inventory is metadata only: MCP names and hashes, never commands, URLs or env.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['admin'],
    inputSchema: z.object({
      type: z.string().max(64).optional().describe('Only flags of this type, e.g. local_mcp_not_in_catalog.'),
    }),
    outputSchema: z.looseObject({
      deviceCount: z.number(),
      devicesWithDrift: z.number(),
      byType: z.record(z.string(), z.number()),
      devices: z.array(
        z.looseObject({
          id: z.string(),
          hostname: z.string(),
          member: z.looseObject({ email: z.string() }).nullable(),
          lastSeenAt: nullableString,
          capturedAt: nullableString,
          drift: z.array(z.looseObject({ type: z.string() })),
        }),
      ),
    }),
    handler: ({ type }: { type?: string }, p) => listDrift(p.organizationId, type),
  },
  {
    name: 'get_usage_summary',
    title: 'Get usage summary',
    description:
      'MCP usage across the organization for a window: total invocations, error rate, p95 latency, daily trend, top tools, and approved MCP servers nobody used. Metadata only — no prompts or arguments are ever recorded.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['admin'],
    inputSchema: z.object({
      days: z.number().int().min(1).max(365).optional().describe('Window length in days, ending now (default 7; capped by retention).'),
      mcpServerId: z.string().min(1).max(255).optional().describe('Only this MCP server.'),
    }),
    outputSchema: z.looseObject({
      totalInvocations: z.number(),
      errorRate: z.number(),
      deniedCount: z.number(),
      notLinkedCount: z.number(),
      notApprovedCount: z.number(),
      p95LatencyMs: z.number().nullable(),
      dailyTrend: z.array(z.looseObject({ date: z.string(), count: z.number() })),
      topTools: z.array(z.looseObject({ mcpServerId: z.string(), toolName: z.string(), count: z.number() })),
      byClient: z.array(z.looseObject({ client: nullableString, count: z.number() })),
      unusedMcpServers: z.array(z.looseObject({ mcpServerId: z.string() })),
      window: z.object({ from: z.string(), to: z.string() }),
    }),
    handler: async ({ days, mcpServerId }: { days?: number; mcpServerId?: string }, p) => {
      const retentionDays = await loadOrgRetentionDays(prisma, p.organizationId)
      const window = parseAnalyticsWindow({ preset: `${days ?? 7}d` }, retentionDays)
      const [summary, unused] = await Promise.all([
        getUsageSummary(p.organizationId, window, { mcpServerId }),
        getUnusedMcp(p.organizationId, window),
      ])
      return { ...summary, unusedMcpServers: unused.unused }
    },
  },
  {
    name: 'list_review_requests',
    title: 'List review requests',
    description:
      'The security review queue in triage order: pending first, most severe first, then oldest. Each request has a deterministic severity chip (high/medium/low/info, authoritative) and, for SkillPacks, advisory aiRisk signals that can move a request up but never below its chip. Also its artifact, submitter, and the SkillPacks reviewed with it. Triage only: approving and rejecting happen in the CheckRail admin UI.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['security'],
    inputSchema: z.object({
      status: z.enum(['pending', 'approved', 'rejected', 'all']).optional().describe('Default pending.'),
      type: z.enum(['bundle', 'skill_pack', 'all']).optional().describe('Default all.'),
    }),
    outputSchema: z.looseObject({
      soloReviewer: z.boolean(),
      reviewRequests: z.array(
        z.looseObject({
          id: z.string(),
          status: z.string(),
          artifactType: z.string(),
          severity: z.enum(['high', 'medium', 'low', 'info']).nullable(),
          dependencyReviews: z.array(z.looseObject({ id: z.string() })),
        }),
      ),
    }),
    handler: (args: { status?: 'pending' | 'approved' | 'rejected' | 'all'; type?: 'bundle' | 'skill_pack' | 'all' }, p) =>
      listReviewQueue(p.organizationId, { ...args, memberId: p.memberId }),
  },
  {
    name: 'get_review_risk_report',
    title: 'Get review risk report',
    description:
      'One review request (a bundle, SkillPack or connector): the deterministic risk report (authoritative — findings with severity and path), advisory aiRisk signals for SkillPacks, and reviewUrl, the link where a human approves or rejects it. There is no approve tool.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['security'],
    inputSchema: z.object({ reviewRequestId: z.string().min(1) }),
    outputSchema: z.looseObject({
      reviewRequest: z.looseObject({ id: z.string(), status: z.string(), artifactType: z.string() }),
      bundleVersion: z.looseObject({ id: z.string(), version: z.number() }).nullable(),
      skillPackVersion: z.looseObject({ id: z.string(), version: z.number() }).nullable(),
      connector: z.looseObject({ slug: z.string(), name: z.string(), status: z.string(), url: z.string() }).nullable(),
      riskReport: z.looseObject({
        severity: z.enum(['high', 'medium', 'low', 'info']),
        counts: z.record(z.string(), z.number()),
        findings: z.array(
          z.looseObject({ severity: z.string(), code: z.string(), title: z.string(), path: z.string() }),
        ),
      }),
      frozen: z.boolean(),
      aiRisk: z
        .looseObject({ severity: z.enum(['high', 'medium']).nullable(), score: z.number() })
        .nullable(),
      reviewUrl: z.string(),
    }),
    handler: ({ reviewRequestId }: { reviewRequestId: string }, p) => getReviewBrief(p.organizationId, reviewRequestId, p.memberId),
  },
  {
    name: 'search_catalog',
    title: 'Search catalog',
    description:
      'Search this organization’s Bundles and SkillPacks by what they are for. Reranked by relevance (TypeSafe) when the org has AI Assist on, otherwise a keyword match (`ranking` says which).',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({ query: z.string().min(1).max(500) }),
    outputSchema: z.looseObject({
      ranking: z.enum(['ai', 'keyword']),
      degradedReason: nullableString,
      results: z.array(
        z.object({
          kind: z.enum(['bundle', 'skill_pack']),
          id: z.string(),
          slug: z.string(),
          displayName: z.string(),
          description: nullableString,
        }),
      ),
    }),
    handler: ({ query }: { query: string }, p) => searchCatalog(p.organizationId, p.memberId, query),
  },
  {
    name: 'search_mcp_registry',
    title: 'Search MCP Registry',
    description:
      'Search the official public MCP Registry (registry.modelcontextprotocol.io) for MCP servers: packages to run locally (npm, pypi, …) and hosted remotes, with the env vars and headers they need. Registry entries are unreviewed third-party metadata — anything you draft from them still goes through security review.',
    scope: CHECKRAIL_READ_SCOPE,
    roles: ['editor'],
    openWorld: true,
    inputSchema: z.object({
      query: z.string().min(1).max(200).describe('Substring of the server name, e.g. "github" or "io.github.getsentry".'),
      limit: z.number().int().min(1).max(50).optional().describe('Default 20.'),
    }),
    outputSchema: z.looseObject({
      servers: z.array(
        z.looseObject({
          name: z.string(),
          description: nullableString,
          version: nullableString,
          repositoryUrl: nullableString,
          packages: z.array(z.looseObject({ registryType: z.string(), identifier: z.string(), transport: z.string() })),
          remotes: z.array(z.looseObject({ type: z.string(), url: z.string() })),
        }),
      ),
    }),
    handler: async ({ query, limit }: { query: string; limit?: number }) => {
      try {
        return { servers: await searchMcpRegistry(query, limit ?? 20) }
      } catch (error) {
        throw new AuthoringError(
          'registry_unavailable',
          503,
          `The MCP Registry is unreachable right now (${error instanceof Error ? error.message : 'failed'}). Ask the user for the command or URL instead.`,
        )
      }
    },
  },

  // --- Write tools (checkrail:author). ADR-0014: drafts and submit-for-review only. ---
  {
    name: 'create_bundle_draft',
    title: 'Create bundle draft',
    description:
      'Create a draft BundleVersion from a checkrail/v1 manifest. The bundle is metadata.name (created if new). Validates first and refuses an invalid manifest with the same issues the admin UI shows. May reference SkillPack versions that are not published yet — they are reviewed together with the bundle. Asks the user to confirm.',
    scope: CHECKRAIL_AUTHOR_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      manifest: z.union([z.string(), z.record(z.string(), z.unknown())]),
      confirmToken: z.string().optional().describe('Legacy clients: token from the confirmation_required response.'),
    }),
    outputSchema: writeOutput,
    // Validate before asking: an invalid manifest is refused now, not after the user says yes.
    confirm: async ({ manifest }: { manifest: unknown }, p) => {
      await validOrThrow(p.organizationId, manifest)
      const m = parsedManifest(manifest)
      const servers = m?.spec?.mcpServers?.map((s) => s.id ?? `${s.connectorRef} (connector)`) ?? []
      const skills = m?.spec?.skillPackRefs?.map((r) => `${r.skillPackId}@${r.version}`) ?? []
      return `Create a draft of bundle "${m?.metadata?.name ?? '?'}" with ${servers.length} MCP server(s)${servers.length ? ` (${servers.join(', ')})` : ''} and ${skills.length} SkillPack(s)${skills.length ? ` (${skills.join(', ')})` : ''}? Nothing reaches a laptop until a reviewer approves and an admin publishes it.`
    },
    handler: async ({ manifest }: { manifest: unknown }, p) => {
      const { bundle, bundleVersion } = await createBundleDraftFromManifest(actorFor(p), manifest)
      return {
        status: 'created',
        bundleId: bundle.id,
        bundleVersionId: bundleVersion.id,
        version: bundleVersion.version,
        adminUrl: `${env.adminOrigin}/bundles/${bundle.id}`,
      }
    },
  },
  {
    name: 'update_bundle_draft',
    title: 'Update bundle draft',
    description:
      'Replace the manifest of a draft (or rejected) BundleVersion. Validates first. A rejected version returns to draft.',
    scope: CHECKRAIL_AUTHOR_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      bundleVersionId: z.string().min(1),
      manifest: z.union([z.string(), z.record(z.string(), z.unknown())]),
    }),
    outputSchema: writeOutput,
    handler: async ({ bundleVersionId, manifest }: { bundleVersionId: string; manifest: unknown }, p) => {
      const version = await updateBundleDraft(actorFor(p), bundleVersionId, manifest)
      return { status: 'updated', bundleVersionId: version.id, version: version.version }
    },
  },
  {
    name: 'create_skill_pack_version',
    title: 'Create SkillPack version',
    description:
      'Create a draft SkillPackVersion from a file tree (SKILL.md at the root). The SkillPack is `slug`, created if new. Files are scanned for credentials and refused if any are found. Use source "imported" for skills copied from this machine, "ai_authored" for skills you wrote.',
    scope: CHECKRAIL_AUTHOR_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      displayName: z.string().max(255).optional(),
      description: z.string().max(2000).optional(),
      source: z.enum(['ai_authored', 'imported']).default('ai_authored'),
      files: z
        .array(
          z.object({
            path: z.string().min(1).max(512).describe('Relative to the skill root, e.g. SKILL.md or scripts/run.sh'),
            content: z.string(),
            encoding: z.enum(['utf8', 'base64']).optional(),
          }),
        )
        .min(1)
        .max(200),
    }),
    outputSchema: writeOutput,
    handler: async (
      args: {
        slug: string
        displayName?: string
        description?: string
        source: 'ai_authored' | 'imported'
        files: { path: string; content: string; encoding?: 'utf8' | 'base64' }[]
      },
      p,
    ) => {
      const created = await createSkillPackVersionFromFiles(actorFor(p), args)
      return {
        status: 'created',
        skillPackId: created.skillPack.id,
        skillPackVersionId: created.skillPackVersion.id,
        slug: created.skillPack.slug,
        version: created.skillPackVersion.version,
        warnings: created.warnings,
        dependencies: created.dependencies,
      }
    },
  },
  {
    name: 'create_connector_draft',
    title: 'Create connector draft',
    description:
      'Draft a connector: an org-level remote MCP server (http or sse) that hosted AI tools reach through CheckRail, outside any Bundle. Use `auth: { type: "oauth" }` for services where each member signs in with their own account (GitHub, Atlassian, Slack). A draft does nothing: an admin sets up sign-in, tests it, and a security reviewer enables it and grants access in the admin UI. A connector you draft always goes to the review inbox. Asks the user to confirm.',
    scope: CHECKRAIL_AUTHOR_SCOPE,
    roles: ['editor'],
    inputSchema: connectorDraftInput.extend({
      confirmToken: z.string().optional().describe('Legacy clients: token from the confirmation_required response.'),
    }),
    outputSchema: writeOutput,
    confirm: ({ slug, url, auth }: { slug: string; url: string; auth?: { type: string } }) =>
      `Create a draft connector "${slug}" for ${url}${auth?.type === 'oauth' ? ' (members sign in with their own accounts)' : ''}? Nobody can use it until a reviewer enables it and grants access in the admin UI.`,
    handler: async (args: z.infer<typeof connectorDraftInput>, p) => {
      const connector = await createConnectorDraft(actorFor(p), connectorDraftInput.parse(args))
      return {
        status: 'created',
        connectorId: connector.id,
        slug: connector.slug,
        adminUrl: `${env.adminOrigin}/connectors/${connector.slug}`,
      }
    },
  },
  {
    name: 'submit_connector_for_review',
    title: 'Submit connector for review',
    description:
      'Submit a draft connector to the security review inbox. Its sign-in must be set up first. Returns a link the reviewer opens in the CheckRail admin UI; enabling, access and tool policy are decided there, never in chat. Asks the user to confirm.',
    scope: CHECKRAIL_AUTHOR_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      connector: z.string().min(1).describe('The connector slug or id'),
      confirmToken: z.string().optional().describe('Legacy clients: token from the confirmation_required response.'),
    }),
    outputSchema: writeOutput,
    // Check before asking: a missing or unready connector is refused now, not after the user says yes.
    confirm: async ({ connector }: { connector: string }, p) => {
      const found = await submittableConnector(actorFor(p), connector)
      return `Submit connector "${found.slug}" for security review? Reviewers will see its URL, sign-in and the tools it advertises.`
    },
    handler: async ({ connector }: { connector: string }, p) => {
      const submitted = await submitConnectorForReview(actorFor(p), connector)
      return {
        status: 'submitted',
        reviewRequestId: submitted.reviewRequest.id,
        reviewUrl: reviewDeepLink(submitted.reviewRequest.id),
      }
    },
  },
  {
    name: 'submit_for_review',
    title: 'Submit for review',
    description:
      'Submit a draft BundleVersion (with any unpublished SkillPacks it references) or a draft SkillPackVersion for security review. Returns a link the reviewer opens in the CheckRail admin UI — approval never happens in chat. Asks the user to confirm.',
    scope: CHECKRAIL_AUTHOR_SCOPE,
    roles: ['editor'],
    inputSchema: z.object({
      bundleVersionId: z.string().min(1).optional(),
      skillPackVersionId: z.string().min(1).optional(),
      confirmToken: z.string().optional().describe('Legacy clients: token from the confirmation_required response.'),
    }),
    outputSchema: writeOutput,
    // Check before asking: a missing or already-submitted version is refused now, not after the user says yes.
    confirm: async ({ bundleVersionId, skillPackVersionId }: { bundleVersionId?: string; skillPackVersionId?: string }, p) => {
      if (!bundleVersionId === !skillPackVersionId) {
        throw new AuthoringError('invalid_request', 400, 'pass exactly one of bundleVersionId or skillPackVersionId')
      }
      if (bundleVersionId) await submittableBundleVersion(p.organizationId, bundleVersionId)
      else await submittableSkillPackVersion(p.organizationId, skillPackVersionId!)
      return `Submit this ${bundleVersionId ? 'bundle version (and the unpublished SkillPacks it references)' : 'SkillPack version'} for security review? Reviewers will see everything in it.`
    },
    handler: async ({ bundleVersionId, skillPackVersionId }: { bundleVersionId?: string; skillPackVersionId?: string }, p) => {
      const actor = actorFor(p)
      const submitted = bundleVersionId
        ? await submitBundleForReview(actor, bundleVersionId)
        : await submitSkillPackForReview(actor, skillPackVersionId!)
      const skillPackReviews =
        'skillPackReviews' in submitted
          ? submitted.skillPackReviews
          : submitted.plan.toReview.map((d) => ({ slug: d.slug, version: d.version }))
      return {
        status: 'submitted',
        reviewRequestId: submitted.reviewRequest.id,
        reviewUrl: reviewDeepLink(submitted.reviewRequest.id),
        skillPackReviews,
      }
    },
  },
]

/** ADR-0023: why a Member's AI tools reach CheckRail itself, in their role's words. Null without a product role. */
export function checkrailAccessSummary(roles: ProductRole[]): string | null {
  if (roles.includes('admin')) return 'Because you’re an admin: read everything in CheckRail, and draft changes for review'
  if (roles.includes('editor')) return 'Because you’re an editor: read Bundles and SkillPacks, and draft changes for review'
  if (roles.includes('security')) return 'Because you review security: read the review queue and risk reports'
  return null
}

/** Tools this principal may see: scope granted AND role permits. An agent never exceeds its human. */
export function visibleTools(principal: Pick<McpPrincipal, 'productRoles' | 'scopes'>): ToolDef[] {
  return TOOLS.filter(
    (tool) =>
      principal.scopes.includes(tool.scope) &&
      tool.roles.some((role) => hasRole(principal.productRoles, role)),
  )
}

/** Prisma rows carry Dates; structuredContent must be plain JSON. */
function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function clientTargetsDoc() {
  // Home-relative so the doc describes the member's laptop, not this server.
  const describe = (os: 'macos' | 'windows') =>
    Object.fromEntries(
      CLIENT_TARGET_IDS.map((id) => {
        const paths = nativePaths(id, os)
        const rel = (p: string) => `~/${relative(paths.home, p).replaceAll('\\', '/')}`
        return [id, { mcpConfigFile: rel(paths.mcpConfigFile), skillsRoot: rel(paths.skillsRoot) }]
      }),
    )
  return {
    clientTargets: CLIENT_TARGET_IDS,
    note: 'Use these ids in spec.mcpServers[].clientTargets to narrow a server to specific tools. Paths are where the desktop agent writes managed config on each OS.',
    macos: describe('macos'),
    windows: describe('windows'),
  }
}

function writeResult(structuredContent: Record<string, unknown>, text = JSON.stringify(structuredContent)) {
  return { structuredContent, content: [{ type: 'text' as const, text }] }
}

export interface CheckRailToolPolicy {
  rules: PolicyRule[]
  subject: PolicySubject
}

export interface ServerOptions {
  onToolCall?: (principal: McpPrincipal, call: ToolCall) => void
  /** Load ADR-0021 tool policy for this principal when not preloaded in authInfo.extra.policy. */
  loadPolicy?: (principal: McpPrincipal) => Promise<CheckRailToolPolicy>
}

/** Per-request factory: the principal arrives via authInfo.extra (set by routes/checkrail-mcp.ts). */
export function createCheckRailMcpFactory(options: ServerOptions = {}): McpServerFactory {
  return async ({ authInfo, era, requestInfo }) => {
    const principal = authInfo?.extra?.principal as McpPrincipal | undefined
    const server = new McpServer(
      { name: 'checkrail', title: 'CheckRail', version: '0.1.0' },
      {
        instructions:
          'CheckRail distributes approved MCP servers and SkillPacks to employee laptops. Read checkrail://guide/authoring before drafting anything. You can read and (with checkrail:author) draft and submit for review; approving, publishing and assigning always happen in the CheckRail admin UI.',
      },
    )
    if (!principal) return server

    const policy =
      (authInfo?.extra?.policy as CheckRailToolPolicy | undefined) ??
      (options.loadPolicy ? await options.loadPolicy(principal) : undefined)
    let calledTool = typeof authInfo?.extra?.calledTool === 'string' ? authInfo.extra.calledTool : undefined
    if (calledTool === undefined && requestInfo && !requestInfo.bodyUsed) {
      calledTool = calledToolName(await requestInfo.clone().json().catch(() => undefined))
    }

    // Install tools/list & tools/call handlers even when tool policy denies every tool.
    server.registerTool('checkrail_none', { inputSchema: z.object({}) }, async () => ({ content: [] })).remove()

    const allowedTools: ToolDef[] = []
    for (const tool of visibleTools(principal)) {
      const annotations = {
        title: tool.title,
        ...(tool.scope === CHECKRAIL_READ_SCOPE ? READ_ONLY : WRITE),
        ...(tool.openWorld ? { openWorldHint: true } : {}),
      }
      const denied =
        Boolean(policy) &&
        evaluateToolPolicy(policy!.rules, CHECKRAIL_MCP_SERVER_ID, { name: tool.name, annotations }, policy!.subject).effect === 'deny'
      if (denied) {
        if (calledTool === tool.name) {
          server.registerTool(tool.name, { inputSchema: z.looseObject({}) }, async () => {
            options.onToolCall?.(principal, {
              toolName: tool.name,
              startedAt: new Date(),
              durationMs: 0,
              status: 'denied',
              errorClass: 'tool_policy',
              protocolEra: era,
              protocolVersion: requestInfo?.headers.get('mcp-protocol-version') ?? null,
            })
            return { isError: true, content: [{ type: 'text' as const, text: POLICY_BLOCKED_TEXT }] }
          })
        }
        continue
      }
      allowedTools.push(tool)
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          annotations,
        },
        async (args: unknown, ctx: { mcpReq: { inputResponses?: Record<string, unknown> } }) => {
          const startedAt = new Date()
          const record = (status: ToolCall['status'], errorClass?: string) =>
            options.onToolCall?.(principal, {
              toolName: tool.name,
              startedAt,
              durationMs: Date.now() - startedAt.getTime(),
              status,
              errorClass,
              protocolEra: era,
              protocolVersion: requestInfo?.headers.get('mcp-protocol-version') ?? null,
            })
          try {
            if (tool.confirm) {
              const { confirmToken, ...payload } = args as { confirmToken?: string }
              const message = await tool.confirm(payload as never, principal)
              if (era === 'modern') {
                // MRTR (2026-07-28): ask through the client, resume on the retried call.
                const responses = ctx.mcpReq.inputResponses
                const answer = acceptedContent<{ confirm?: boolean }>(responses, 'confirm')
                if (!answer && responses?.confirm === undefined) {
                  return inputRequired({
                    inputRequests: {
                      confirm: inputRequired.elicit({
                        message,
                        requestedSchema: {
                          type: 'object',
                          properties: { confirm: { type: 'boolean', title: 'Confirm' } },
                          required: ['confirm'],
                        },
                      }),
                    },
                  })
                }
                if (answer?.confirm !== true) return writeResult({ status: 'cancelled', message: 'The user declined.' })
              } else if (!verifyConfirmToken(confirmToken, principal.grantId, tool.name, payload)) {
                const token = mintConfirmToken(principal.grantId, tool.name, payload)
                // The token goes in the text too: clients without the outputSchema (claude.ai via the gateway's call_tool) show the model text only.
                return writeResult(
                  { status: 'confirmation_required', message, confirmToken: token, expiresInSeconds: CONFIRM_TTL_MS / 1000 },
                  `Ask the user: ${message} If they agree, call ${tool.name} again with exactly the same arguments plus confirmToken: ${token}`,
                )
              }
            }
            const result = await tool.handler(args as never, principal)
            if (result === null) {
              record('error', 'not_found')
              return { isError: true, content: [{ type: 'text' as const, text: 'Not found in this organization.' }] }
            }
            const structuredContent = toJson(result) as Record<string, unknown>
            record('ok')
            return {
              structuredContent,
              content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
            }
          } catch (error) {
            if (error instanceof AuthoringError) {
              record('error', error.code)
              return {
                isError: true,
                structuredContent: { status: 'error', error: error.code, detail: error.message, ...error.extra },
                content: [{ type: 'text' as const, text: `${error.code}: ${error.message}${error.extra.issues ? `\n${JSON.stringify(error.extra.issues)}` : ''}` }],
              }
            }
            record('error', 'internal_error')
            throw error
          }
        },
      )
    }

    if (principal.scopes.includes(CHECKRAIL_READ_SCOPE)) {
      server.registerResource(
        'checkrail-v1-schema',
        'checkrail://schema/checkrail-v1',
        {
          title: 'checkrail/v1 manifest JSON Schema',
          description: 'JSON Schema (2020-12) for Bundle manifests, plus the SkillPack ref schema it references.',
          mimeType: 'application/schema+json',
        },
        async (uri) => ({
          contents: [
            { uri: uri.href, mimeType: 'application/schema+json', text: JSON.stringify(bundleSchema, null, 2) },
            {
              uri: `${uri.href}/skill-pack-ref`,
              mimeType: 'application/schema+json',
              text: JSON.stringify(skillPackRefSchema, null, 2),
            },
          ],
        }),
      )
      server.registerResource(
        'client-targets',
        'checkrail://schema/client-targets',
        {
          title: 'Client Targets',
          description: 'Supported Client Target ids with their native MCP config and skills paths per OS.',
          mimeType: 'application/json',
        },
        async (uri) => ({
          contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(clientTargetsDoc(), null, 2) }],
        }),
      )
      server.registerResource(
        'authoring-guide',
        'checkrail://guide/authoring',
        {
          title: 'Authoring guide',
          description: 'How to author Bundles and SkillPacks for CheckRail: conventions, secrets, and the review workflow.',
          mimeType: 'text/markdown',
        },
        async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: AUTHORING_GUIDE }] }),
      )
    }
    // Catalog resources mirror list_bundles / list_skill_packs, so they follow those tools' gates (including tool policy).
    const visible = new Set(allowedTools.map((t) => t.name))
    const catalogResource = (name: string, uri: string, title: string, load: () => Promise<unknown>) =>
      server.registerResource(name, uri, { title, mimeType: 'application/json' }, async (u) => ({
        contents: [{ uri: u.href, mimeType: 'application/json', text: JSON.stringify(toJson(await load()), null, 2) }],
      }))
    if (visible.has('list_bundles')) {
      catalogResource('catalog-bundles', 'checkrail://catalog/bundles', 'Bundles in this organization', () =>
        listBundles(principal.organizationId),
      )
    }
    if (visible.has('list_skill_packs')) {
      catalogResource('catalog-skill-packs', 'checkrail://catalog/skill-packs', 'SkillPacks in this organization', () =>
        listSkillPacks(principal.organizationId),
      )
    }
    if (principal.scopes.includes(CHECKRAIL_READ_SCOPE)) {
      server.registerResource(
        'bundle-examples',
        new ResourceTemplate('checkrail://examples/bundle/{name}', {
          list: () => ({
            resources: Object.entries(BUNDLE_EXAMPLES).map(([name, example]) => ({
              uri: `checkrail://examples/bundle/${name}`,
              name,
              description: example.description,
              mimeType: 'application/yaml',
            })),
          }),
          complete: { name: () => Object.keys(BUNDLE_EXAMPLES) },
        }),
        {
          title: 'Example bundle manifests',
          description: 'Annotated checkrail/v1 examples: stdio with a keychain secret, remote servers, servers plus SkillPacks.',
          mimeType: 'application/yaml',
        },
        async (uri, { name }) => {
          const example = BUNDLE_EXAMPLES[String(name)]
          if (!example) throw new ResourceNotFoundError(uri.href)
          return { contents: [{ uri: uri.href, mimeType: 'application/yaml', text: example.manifest }] }
        },
      )
    }

    // A prompt is offered only when every tool it drives is visible to this principal.
    const canUse = (...tools: string[]) => tools.every((t) => visible.has(t))
    if (canUse('create_bundle_draft', 'create_skill_pack_version', 'submit_for_review')) {
      server.registerPrompt(
        'import-my-setup',
        {
          title: 'Import my setup',
          description:
            'Copy the MCP servers and skills on this machine into CheckRail as one draft bundle, submitted for review, so your team can get them too.',
        },
        async () => importMySetupPrompt(await memberName(principal.memberId)),
      )
    }
    if (canUse('create_bundle_draft', 'submit_for_review')) {
      server.registerPrompt(
        'draft-bundle',
        {
          title: 'Draft a bundle',
          description: 'Describe what your team needs; get a validated draft bundle submitted for review.',
          argsSchema: z.object({ intent: z.string().optional().describe('What the bundle is for, e.g. "GitHub + Linear for the platform team"') }),
        },
        async ({ intent }) => draftBundlePrompt(intent),
      )
    }
    if (canUse('create_skill_pack_version', 'submit_for_review', 'search_catalog')) {
      server.registerPrompt(
        'draft-skill-pack',
        {
          title: 'Draft a SkillPack',
          description: 'Describe a skill your team needs; get a draft SkillPack submitted for review.',
          argsSchema: z.object({ intent: z.string().optional().describe('What the skill should do, e.g. "our PR review checklist"') }),
        },
        async ({ intent }) => draftSkillPackPrompt(intent),
      )
    }
    if (canUse('list_drift', 'get_inventory_summary', 'get_usage_summary')) {
      server.registerPrompt(
        'explain-drift',
        {
          title: 'Explain drift',
          description: 'What is drifting across your laptops and what to do about it — ending in a draft fix submitted for review.',
        },
        async () => explainDriftPrompt(canUse('create_bundle_draft', 'submit_for_review')),
      )
    }
    if (canUse('list_review_requests', 'get_review_risk_report')) {
      server.registerPrompt(
        'review-brief',
        {
          title: 'Review brief',
          description: 'Triage the review queue: risk report first, advisory signals second, the link to decide in the browser last.',
          argsSchema: z.object({ reviewRequestId: z.string().optional().describe('One review request; omit for the whole pending queue.') }),
        },
        async ({ reviewRequestId }) => reviewBriefPrompt(reviewRequestId),
      )
    }
    if (canUse('list_drift', 'search_mcp_registry', 'create_bundle_draft', 'submit_for_review')) {
      server.registerPrompt(
        'promote-observed-mcp',
        {
          title: 'Promote an observed MCP server',
          description: 'Turn an MCP server members run unmanaged into a draft bundle entry, submitted for review.',
          argsSchema: z.object({ mcpName: z.string().optional().describe('The MCP name from a local_mcp_not_in_catalog drift flag.') }),
        },
        async ({ mcpName }) => promoteObservedMcpPrompt(mcpName),
      )
    }
    return server
  }
}

async function memberName(memberId: string): Promise<string> {
  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: { user: { select: { name: true, email: true } } },
  })
  return member?.user.name || member?.user.email.split('@')[0] || 'me'
}
