import { SKILL_PACKS_SERVER_ID } from '@checkrail-ai/manifest-schema'
import { SkillsExtension, type Skill, type SkillReadResult } from '@modelcontextprotocol/server/ext/skills'
import type { McpServer } from '@modelcontextprotocol/server'
import { and, or } from '@prisma/orm-postgres/orm-client'
import { z } from 'zod'
import { orm } from '../db.js'
import { env } from '../env.js'
import type { InvocationEventInput } from '../events/emit.js'

/** Skills over MCP (ADR-0032): the Member's assigned SkillPacks on the aggregated Org endpoint. */
export const LIST_SKILLS = 'list_skills'
export const READ_SKILL = 'read_skill'
const SKILL_TOOLS = [LIST_SKILLS, READ_SKILL]
const FILE_TIMEOUT_MS = 20_000

export interface AssignedSkill {
  versionId: string
  slug: string
  version: number
  skill: Skill
}

export interface SkillPackRef {
  skillPackId: string
  version: number
}

/** Skill and resource requests need no MCP server, so they connect to none. */
export function isSkillRequest(body: unknown): boolean {
  const { method, params } = (body ?? {}) as { method?: unknown; params?: { name?: unknown } }
  if (typeof method !== 'string') return false
  return method.startsWith('skills/') || method.startsWith('resources/') || (method === 'tools/call' && SKILL_TOOLS.includes(params?.name as string))
}

/**
 * The first ref to each pack wins: refs come highest-priority Bundle first, and name a pack by id or
 * slug. An exact id beats another pack's slug, as in the API's findPackByRef.
 */
export function pickPackVersions(refs: SkillPackRef[], packs: { id: string; slug: string }[]): { skillPackId: string; version: number }[] {
  const picked = new Map<string, number>()
  for (const ref of refs) {
    const pack = packs.find((p) => p.id === ref.skillPackId) ?? packs.find((p) => p.slug === ref.skillPackId)
    if (pack && !picked.has(pack.id)) picked.set(pack.id, ref.version)
  }
  return [...picked].map(([skillPackId, version]) => ({ skillPackId, version }))
}

/**
 * The skills to serve, or null when the organization has not turned this on. Read on every request, so
 * an unassigned pack is gone on the next one. Versions with no manifest, or that MCP cannot serve, are left out.
 * ponytail: loads every assigned entry (up to 512 file rows each) even to read one file. Upgrade path:
 * narrow by slug, which is in the address, if large catalogs show up in latency.
 */
export async function loadAssignedSkills(organizationId: string, refs: SkillPackRef[]): Promise<AssignedSkill[] | null> {
  const settings = await orm.OrganizationSettings.where({ organizationId }).select('skillsOverMcpEnabled').first()
  if (!settings?.skillsOverMcpEnabled) return null
  if (refs.length === 0) return []
  const names = refs.map((r) => r.skillPackId)
  const packs = await orm.SkillPack.where({ organizationId })
    .where((p) => or(p.id.in(names), p.slug.in(names)))
    .select('id', 'slug')
    .all()
  const wanted = pickPackVersions(refs, packs)
  if (wanted.length === 0) return []
  const versions = await orm.SkillPackVersion.where({ status: 'published' })
    .where((v) => or(...wanted.map((w) => and(v.skillPackId.eq(w.skillPackId), v.version.eq(w.version)))))
    .select('id', 'version', 'skillManifest')
    .include('skillPack', (p) => p.select('slug'))
    .orderBy((v) => v.skillPack.slug.asc())
    .all()
  return versions.flatMap((v) => {
    const manifest = v.skillManifest as unknown as { skill?: Skill } | null
    return manifest?.skill && v.skillPack ? [{ versionId: v.id, slug: v.skillPack.slug, version: v.version, skill: manifest.skill }] : []
  })
}

export interface OrgSkillsContext {
  skills: AssignedSkill[]
  /** The file's bytes, or null when the API refuses (the assignment or the setting just changed). */
  fetchFile: (versionId: string, path: string) => Promise<Uint8Array | null>
  record: (event: Pick<InvocationEventInput, 'mcpServerId' | 'toolName' | 'startedAt' | 'durationMs' | 'status' | 'errorClass'>) => void
}

/** Only the API reads SkillPack storage. The Member's own token goes along, and the API checks access again. */
export function apiFileReader(authorization: string): OrgSkillsContext['fetchFile'] {
  return async (versionId, path) => {
    const response = await fetch(`${env.apiUrl}/v1/skill-pack-versions/${encodeURIComponent(versionId)}/file?path=${encodeURIComponent(path)}`, {
      headers: { authorization },
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 404) return null
      throw new Error(`skill file: API answered ${response.status}`)
    }
    return new Uint8Array(await response.arrayBuffer())
  }
}

/** Text only when it survives the round trip byte for byte, so the digest an AI tool computes still matches. */
function fileContent(path: string, bytes: Uint8Array): SkillReadResult {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return { text, mimeType: path.toLowerCase().endsWith('.md') ? 'text/markdown' : 'text/plain' }
  } catch {
    return { bytes, mimeType: 'application/octet-stream' }
  }
}

/** The protocol methods and the two fallback tools, over one list of skills and one way to read a file. */
export function createOrgSkills(ctx: OrgSkillsContext) {
  const files = new Map(
    ctx.skills.flatMap((assigned) => {
      const { skill } = assigned
      if (skill.resources === 'dynamic') return []
      const root = skill.uri.slice(0, skill.uri.lastIndexOf('/') + 1)
      return skill.resources.map(({ uri }) => [uri, { assigned, path: uri.slice(root.length).split('/').map(decodeURIComponent).join('/') }] as const)
    }),
  )

  async function read(uri: string) {
    const file = files.get(uri)
    if (!file) return undefined
    const { assigned, path } = file
    const startedAt = new Date()
    const record = (errorClass?: string) =>
      ctx.record({
        mcpServerId: SKILL_PACKS_SERVER_ID,
        toolName: `${assigned.slug}@v${assigned.version}`,
        startedAt: startedAt.toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        status: errorClass ? 'error' : 'ok',
        ...(errorClass ? { errorClass } : {}),
      })
    try {
      const bytes = await ctx.fetchFile(assigned.versionId, path)
      record(bytes ? undefined : 'not_found')
      return bytes ? { assigned, path, content: fileContent(path, bytes) } : undefined
    } catch (error) {
      record('skill_file_unavailable')
      console.warn(`[gateway] skill file of ${assigned.slug}@v${assigned.version} failed:`, error instanceof Error ? error.message : error)
      throw new Error('This skill file could not be read. Try again later.')
    }
  }

  return {
    /** How many tools `registerTools` adds. */
    toolCount: ctx.skills.length > 0 ? SKILL_TOOLS.length : 0,
    extension: new SkillsExtension({
      source: {
        list: async () => ({ skills: ctx.skills.map((s) => s.skill) }),
        get: async (uri) => ctx.skills.find((s) => s.skill.uri === uri)?.skill,
        read: async (uri) => (await read(uri))?.content,
        // Clients that browse resources find each SKILL.md there too.
        listResources: async () =>
          ctx.skills.map(({ skill }) => ({
            uri: skill.uri,
            name: String(skill.frontmatter.name),
            description: String(skill.frontmatter.description),
            mimeType: 'text/markdown',
          })),
      },
    }),
    /** For AI tools without the extension. Not shown to a Member with nothing to read. */
    registerTools(server: McpServer): void {
      if (ctx.skills.length === 0) return
      const annotations = { readOnlyHint: true, openWorldHint: false }
      server.registerTool(
        LIST_SKILLS,
        {
          description: `The skills your organization assigned to you: reviewed instructions for specific tasks. Before a task that one of them covers, read it with ${READ_SKILL} and follow it.`,
          inputSchema: z.object({}),
          annotations,
        },
        async () => ({
          content: [{
            type: 'text' as const,
            text: JSON.stringify(
              ctx.skills.map(({ skill, slug, version }) => ({
                name: skill.frontmatter.name,
                description: skill.frontmatter.description,
                uri: skill.uri,
                skillPack: `${slug} v${version}`,
              })),
            ),
          }],
        }),
      )
      server.registerTool(
        READ_SKILL,
        {
          description: `Read one skill, or one of its supporting files, by its skill:// address. Get a skill's address from ${LIST_SKILLS}. Reading its SKILL.md also lists the addresses of its other files: read those only when the skill refers to them.`,
          inputSchema: z.object({ uri: z.string().describe('The skill:// address, exactly as listed.') }),
          annotations,
        },
        async ({ uri }) => {
          const text = (value: string) => ({ type: 'text' as const, text: value })
          try {
            const file = await read(uri)
            if (!file) return { isError: true, content: [text(`No skill file at ${uri}. Call ${LIST_SKILLS} for the skills available to you.`)] }
            const { assigned, path, content } = file
            const others = uri === assigned.skill.uri && assigned.skill.resources !== 'dynamic' ? assigned.skill.resources.filter((r) => r.uri !== uri) : []
            return {
              content: [
                text(`SkillPack ${assigned.slug} v${assigned.version}, ${path}`),
                'text' in content
                  ? text(content.text)
                  : { type: 'resource' as const, resource: { uri, mimeType: content.mimeType, blob: Buffer.from(content.bytes).toString('base64') } },
                ...(others.length > 0 ? [text(`Other files in this skill:\n${others.map((r) => r.uri).join('\n')}`)] : []),
              ],
            }
          } catch (error) {
            return { isError: true, content: [text((error as Error).message)] }
          }
        },
      )
    },
  }
}
