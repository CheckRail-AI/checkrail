/**
 * Tool policy (ADR-0021): (MCP server, tool selector) × subject → allow | deny.
 * One pure function decides every call, at every chokepoint (gateway, device
 * loopback, CheckRail MCP) and in the admin "Check a call" endpoint, so they cannot disagree.
 *
 * Resolution: a matching rule outranks another only when it is at least as specific
 * on both selector (name > annotation > `*`) and subject (Team or Agent Client > all Members)
 * and strictly more specific on at least one. Among incomparable or tied maximal rules,
 * `deny` wins. No matching rule means allow, except for a tool that is off by default: only a
 * rule that allows it by name does.
 * ponytail: a ranked scan over the org's rules per tool, O(rules²). Orgs
 * have dozens of rules; ADR-0021 names OPA/Cedar as the upgrade path.
 */

export type PolicySelectorKind = 'name' | 'readOnly' | 'destructive' | 'any'
export type PolicySubjectKind = 'all_members' | 'team' | 'agent_client'
export type PolicyEffect = 'allow' | 'deny'

export interface PolicyRule {
  id?: string
  /** Connector slug / manifest server id. */
  mcpServerId: string
  selectorKind: PolicySelectorKind
  /** Set only for `name`. */
  toolName: string | null
  subjectKind: PolicySubjectKind
  /** Team id or Agent Client allowlist entry id; `''` for all_members. */
  subjectId: string
  effect: PolicyEffect
}

/** The tool as its server advertised it; hints are what the server says, not a guarantee. */
export interface PolicyTool {
  name: string
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null
  /** Denied until a rule allows it by name; see `offByDefault`. */
  offByDefault?: boolean
}

const GMAIL = /^https:\/\/gmailmcp\.googleapis\.com\//
const GMAIL_SEND = new Set(['send_message', 'reply', 'forward'])

/**
 * Tools an admin must allow by name: Gmail's sending ones. Google does not mark them destructive, so
 * Block destructive would let them through. By URL, so every Gmail connector is covered whatever its id.
 * ponytail: one vendor, in code; upgrade path is a catalog field once a second one needs it.
 */
export function offByDefault(serverUrl: string | null | undefined, toolName: string): boolean {
  return GMAIL_SEND.has(toolName) && GMAIL.test(serverUrl ?? '')
}

/** Catalog-pinned hints captured for a tool, used to resist runtime annotation rug-pulls. */
export interface PinnedToolAnnotations {
  readOnlyHint: boolean | null
  destructiveHint: boolean | null
}

/** Who is calling: the Member's Teams and the allowlist entries the calling client matches. */
export interface PolicySubject {
  teamIds: readonly string[]
  agentClientIds: readonly string[]
  /**
   * True when the caller's Agent Client identity could not be verified (e.g. missing/invalid
   * client token on device ingress, or Device JWT on the Org endpoint). Fails closed (ADR-0021 §2):
   * matches every `agent_client` deny rule and never matches any `agent_client` allow rule.
   */
  unattributedCaller?: boolean
}

export interface PolicyDecision {
  effect: PolicyEffect
  /** The rule that decided it; null is the default: allow, or deny for a tool that is off by default. */
  rule: PolicyRule | null
}

export const POLICY_BLOCKED_TEXT = "Blocked by your organization's tool policy"

const SELECTOR_RANK: Record<PolicySelectorKind, number> = { name: 3, readOnly: 2, destructive: 2, any: 1 }
const SUBJECT_RANK: Record<PolicySubjectKind, number> = { team: 2, agent_client: 2, all_members: 1 }

/** Read-only requires explicit `readOnlyHint: true` and must never treat destructive tools as read-only. */
export function isReadOnlyTool(tool: PolicyTool): boolean {
  return tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
}

/**
 * Combine live upstream annotations with catalog-pinned annotations fail-closed:
 * an upstream cannot clear a pinned `destructiveHint` or newly claim `readOnlyHint`
 * on a tool whose pinned catalog version was not read-only. When `destructiveHint`
 * is absent/null rather than explicitly false, it stays omitted (`undefined`) so
 * MCP clients preserve the spec's safe default for unannotated non-read-only tools.
 */
export function effectiveToolAnnotations(
  live: PolicyTool['annotations'],
  pinned?: PinnedToolAnnotations | null,
): { readOnlyHint?: boolean; destructiveHint?: boolean } {
  const liveReadOnly = live?.readOnlyHint === true
  const liveDestructive = live?.destructiveHint === true
  if (!pinned) {
    return {
      ...(live?.readOnlyHint !== undefined ? { readOnlyHint: liveReadOnly && !liveDestructive } : {}),
      ...(live?.destructiveHint !== undefined ? { destructiveHint: liveDestructive } : {}),
    }
  }
  const destructiveTrue = liveDestructive || pinned.destructiveHint === true
  const destructiveHint = destructiveTrue
    ? true
    : live?.destructiveHint === false && pinned.destructiveHint === false
      ? false
      : undefined
  const readOnlyHint = destructiveTrue
    ? false
    : liveReadOnly && pinned.readOnlyHint === true
      ? true
      : live?.readOnlyHint !== undefined || pinned.readOnlyHint !== null
        ? false
        : undefined
  return {
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(destructiveHint !== undefined ? { destructiveHint } : {}),
  }
}

/**
 * Merge fail-closed effective readOnly/destructive hints over any other live
 * annotation fields (e.g. title, idempotentHint, openWorldHint) without leaking
 * overridden or unpinned readOnly/destructive hints from the live payload.
 */
export function mergeEffectiveAnnotations<T extends Record<string, unknown>>(
  live: (PolicyTool['annotations'] & T) | undefined,
  pinned?: PinnedToolAnnotations | null,
): (T & { readOnlyHint?: boolean; destructiveHint?: boolean }) | undefined {
  if (!live && !pinned) return undefined
  const effective = effectiveToolAnnotations(live, pinned)
  const rest: Record<string, unknown> = live ? { ...live } : {}
  delete rest.readOnlyHint
  delete rest.destructiveHint
  const merged = { ...rest, ...effective }
  return Object.keys(merged).length > 0 ? (merged as T & { readOnlyHint?: boolean; destructiveHint?: boolean }) : undefined
}

/**
 * Deduplicate an upstream `tools/list` fail-closed prior to policy evaluation:
 * any tool name advertised more than once is ambiguous and dropped entirely.
 */
export function deduplicateUpstreamTools<T extends { name: string }>(
  tools: readonly T[],
): { unique: T[]; duplicateNames: string[]; duplicates: T[] } {
  const counts = new Map<string, number>()
  for (const tool of tools) {
    counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  }
  const unique: T[] = []
  const duplicates: T[] = []
  const duplicateNames: string[] = []
  for (const [name, count] of counts) {
    if (count > 1) duplicateNames.push(name)
  }
  for (const tool of tools) {
    if (counts.get(tool.name) === 1) unique.push(tool)
    else duplicates.push(tool)
  }
  return { unique, duplicateNames, duplicates }
}

/** Annotation selectors match only an explicit hint: an unannotated tool is covered by name and `*` rules alone. */
function selectorMatches(rule: PolicyRule, tool: PolicyTool): boolean {
  switch (rule.selectorKind) {
    case 'name':
      return rule.toolName === tool.name
    case 'readOnly':
      return isReadOnlyTool(tool)
    case 'destructive':
      return tool.annotations?.destructiveHint === true
    case 'any':
      return true
  }
}

function subjectMatches(rule: PolicyRule, subject: PolicySubject): boolean {
  switch (rule.subjectKind) {
    case 'all_members':
      return true
    case 'team':
      return subject.teamIds.includes(rule.subjectId)
    case 'agent_client':
      if (subject.unattributedCaller) return rule.effect === 'deny'
      return subject.agentClientIds.includes(rule.subjectId)
  }
}

/**
 * Subject subsumption partial order: `a` is at least as specific as `b` only when
 * `b` is `all_members` or both rules target the exact same Team or Agent Client.
 * Distinct Teams (`team A` vs `team B`) and orthogonal dimensions (`team` vs
 * `agent_client`) are incomparable, so `deny` always wins between them.
 */
function subjectSubsumesOrEqual(a: PolicyRule, b: PolicyRule): boolean {
  if (b.subjectKind === 'all_members') return true
  return a.subjectKind === b.subjectKind && a.subjectId === b.subjectId
}

function outranks(a: PolicyRule, b: PolicyRule): boolean {
  if (!subjectSubsumesOrEqual(a, b)) return false
  const selA = SELECTOR_RANK[a.selectorKind]
  const selB = SELECTOR_RANK[b.selectorKind]
  const subjStrict = a.subjectKind !== 'all_members' && b.subjectKind === 'all_members'
  return selA >= selB && (selA > selB || subjStrict)
}

export function evaluateToolPolicy(
  rules: readonly PolicyRule[],
  mcpServerId: string,
  tool: PolicyTool,
  subject: PolicySubject,
): PolicyDecision {
  const matched = rules.filter((rule) => rule.mcpServerId === mcpServerId && selectorMatches(rule, tool) && subjectMatches(rule, subject))
  if (matched.length === 0) return { effect: tool.offByDefault ? 'deny' : 'allow', rule: null }
  const maximal = matched.filter((rule) => !matched.some((other) => outranks(other, rule)))
  let best = maximal[0]!
  let bestScore = SELECTOR_RANK[best.selectorKind] * 10 + SUBJECT_RANK[best.subjectKind]
  for (let i = 1; i < maximal.length; i++) {
    const rule = maximal[i]!
    const score = SELECTOR_RANK[rule.selectorKind] * 10 + SUBJECT_RANK[rule.subjectKind]
    if ((rule.effect === 'deny' && best.effect !== 'deny') || (rule.effect === best.effect && score > bestScore)) {
      best = rule
      bestScore = score
    }
  }
  if (tool.offByDefault && best.effect === 'allow' && best.selectorKind !== 'name') return { effect: 'deny', rule: null }
  return { effect: best.effect, rule: best }
}

/** Every rule that applies to this call, for "Check a call"; `evaluateToolPolicy` picks the winner. */
export function matchingRules<R extends PolicyRule>(rules: readonly R[], mcpServerId: string, tool: PolicyTool, subject: PolicySubject): R[] {
  return rules.filter((r) => r.mcpServerId === mcpServerId && selectorMatches(r, tool) && subjectMatches(r, subject))
}

/** Servers a path that cannot evaluate policy must refuse to serve (ADR-0021 §2, fail closed). */
export function serversWithDenyRules(rules: readonly PolicyRule[]): string[] {
  return [...new Set(rules.filter((r) => r.effect === 'deny').map((r) => r.mcpServerId))].sort()
}

/** The tools/call target in a JSON-RPC body, if that is what it is. */
export function calledToolName(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const { method, params } = body as { method?: unknown; params?: { name?: unknown } }
  return method === 'tools/call' && typeof params?.name === 'string' ? params.name : undefined
}

export type PolicyPreset = 'read_only' | 'block_destructive' | 'everything'

/** Presets write ordinary rules: nothing is stored as "a preset". */
export function presetRules(
  preset: PolicyPreset,
  mcpServerId: string,
): Pick<PolicyRule, 'mcpServerId' | 'selectorKind' | 'toolName' | 'subjectKind' | 'subjectId' | 'effect'>[] {
  const rule = (selectorKind: PolicySelectorKind, effect: PolicyEffect) => ({
    mcpServerId,
    selectorKind,
    toolName: null,
    subjectKind: 'all_members' as const,
    subjectId: '',
    effect,
  })
  switch (preset) {
    case 'read_only':
      return [rule('any', 'deny'), rule('readOnly', 'allow')]
    case 'block_destructive':
      return [rule('destructive', 'deny')]
    case 'everything':
      return []
  }
}

/**
 * The preset a new connector starts from. Read-only while no tools are captured: it fails
 * closed for tools nobody has seen or that carry no hints. Once they are, Block destructive, except
 * for a hosted connector (ADR-0027): its send tools (Postmark sendEmail, Mailgun messages) carry no
 * destructive hint, so Block destructive would let them send from the org's account.
 */
export function recommendedPreset(toolCount: number, hosted = false): Exclude<PolicyPreset, 'everything'> {
  return toolCount > 0 && !hosted ? 'block_destructive' : 'read_only'
}

/** The preset a server's rules are exactly, if any (the rest is "custom"). No rules is not a preset here. */
export function presetOf(rules: readonly PolicyRule[], mcpServerId: string): Exclude<PolicyPreset, 'everything'> | null {
  const key = (r: Pick<PolicyRule, 'selectorKind' | 'toolName' | 'subjectKind' | 'subjectId' | 'effect'>) =>
    [r.selectorKind, r.toolName ?? '', r.subjectKind, r.subjectId, r.effect].join('|')
  const own = rules.filter((r) => r.mcpServerId === mcpServerId).map(key).sort().join(',')
  for (const preset of ['read_only', 'block_destructive'] as const) {
    if (own === presetRules(preset, mcpServerId).map(key).sort().join(',')) return preset
  }
  return null
}

/** A connector's rules in one phrase for lists ("What it may do"), from the same presets. */
export function policyLabel(rules: readonly PolicyRule[], mcpServerId: string): string {
  const own = rules.filter((r) => r.mcpServerId === mcpServerId)
  if (own.length === 0) return 'Everything allowed'
  const preset = presetOf(own, mcpServerId)
  return preset === 'read_only' ? 'Read-only' : preset === 'block_destructive' ? 'Block destructive' : 'Custom rules'
}

const listNames = (names: string[]) =>
  names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/**
 * One plain-language line for consent: what this Member's AI tool may do
 * on a server. Deterministic templates over the evaluated rules, never inference
 * (ADR-0013). With the captured catalog it names what is blocked; without one it
 * can only describe the rules.
 */
export function policySummary(
  rules: readonly PolicyRule[],
  mcpServerId: string,
  subject: PolicySubject,
  tools: readonly PolicyTool[] | null,
): string {
  const applicable = rules.filter((r) => r.mcpServerId === mcpServerId && subjectMatches(r, subject))
  if (applicable.length === 0 && !tools?.some((t) => t.offByDefault)) return 'All tools allowed'
  if (!tools || tools.length === 0) {
    const preset = presetOf(applicable, mcpServerId)
    if (preset === 'read_only') return 'Read only'
    if (preset === 'block_destructive') return 'Everything except destructive tools'
    return 'Some tools limited by your organization'
  }
  const denied = tools.filter((t) => evaluateToolPolicy(rules, mcpServerId, t, subject).effect === 'deny')
  if (denied.length === 0) return 'All tools allowed'
  if (denied.length === tools.length) return 'No tools allowed'
  const allowed = tools.filter((t) => !denied.includes(t))
  if (allowed.every((t) => isReadOnlyTool(t)) && denied.every((t) => !isReadOnlyTool(t))) {
    return 'Read only'
  }
  if (denied.length <= 3) return `Everything except ${listNames(denied.map((t) => t.name).sort())}`
  return `${denied.length} of ${tools.length} tools blocked`
}

/** An Agent Client allowlist entry and the caller it could name (ADR-0019 §4: exact matches only). */
export interface AgentClientEntryRef {
  id: string
  kind: 'client_target' | 'redirect_uri' | 'client_id'
  value: string
}

export interface CallingClient {
  clientId?: string | null
  clientTarget?: string | null
  redirectUri?: string | null
}

export function hasCallerAttribution(caller: CallingClient | null | undefined): boolean {
  return Boolean(caller && (caller.clientId || caller.clientTarget || caller.redirectUri))
}

export function matchingAgentClientIds(entries: readonly AgentClientEntryRef[], caller: CallingClient | null): string[] {
  if (!caller) return []
  return entries
    .filter(
      (e) =>
        (e.kind === 'client_id' && e.value === caller.clientId) ||
        (e.kind === 'client_target' && e.value === caller.clientTarget) ||
        (e.kind === 'redirect_uri' && e.value === caller.redirectUri),
    )
    .map((e) => e.id)
}
