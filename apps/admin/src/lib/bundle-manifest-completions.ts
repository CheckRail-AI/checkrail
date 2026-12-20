import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { Text } from '@codemirror/state'
import { CLIENT_TARGET_IDS } from '@checkrail-ai/manifest-schema/client-targets'

export interface SkillPackCatalogEntry {
  slug: string
  displayName: string
  latestPublishedVersion: number | null
}

const TRANSPORTS = ['stdio', 'sse', 'http'] as const
const TOP_KEYS = ['apiVersion', 'kind', 'metadata', 'spec']
const METADATA_KEYS = ['name', 'displayName', 'description']
const SPEC_KEYS = ['clientTargets', 'mcpServers', 'skillPackRefs']
const MCP_KEYS = [
  'id',
  'displayName',
  'transport',
  'clientTargets',
  'command',
  'args',
  'url',
  'proxy',
  'env',
  'auth',
]
const REF_KEYS = ['skillPackId', 'version', 'clientTargets']

function opt(label: string, type: string, detail?: string, apply?: string): Completion {
  return { label, type, detail, ...(apply != null ? { apply } : {}) }
}

/** Insert a leading space when accepting a value immediately after `:` with no space yet. */
function valueApply(spaceAfterColon: string, partial: string, value: string): string {
  if (partial.length === 0 && spaceAfterColon === '') return ` ${value}`
  return value
}

function keyApply(key: string): string {
  return `${key}: `
}

export function yamlPathAt(doc: Text, pos: number): string[] {
  const frames: { indent: number; key: string }[] = []
  const endLine = doc.lineAt(pos).number

  for (let n = 1; n <= endLine; n++) {
    const text = doc.line(n).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = text.length - text.trimStart().length
    while (frames.length > 0 && frames[frames.length - 1].indent >= indent) {
      frames.pop()
    }

    const keyLine = text.match(/^\s*([\w]+):\s*(.*)$/)
    if (keyLine) {
      frames.push({ indent, key: keyLine[1] })
      continue
    }

    const listItem = text.match(/^\s*-\s*(.*)$/)
    if (listItem) {
      const parent = frames[frames.length - 1]
      if (parent) {
        frames.push({ indent, key: `${parent.key}[]` })
        const inlineKey = listItem[1].match(/^([\w]+):/)
        if (inlineKey) frames.push({ indent: indent + 2, key: inlineKey[1] })
      }
    }
  }

  return frames.map((f) => f.key)
}

export function siblingSkillPackId(doc: Text, lineNumber: number): string | null {
  const line = doc.line(lineNumber)
  const itemIndent = line.text.length - line.text.trimStart().length

  for (let n = lineNumber - 1; n >= 1; n--) {
    const text = doc.line(n).text
    const indent = text.length - text.trimStart().length
    const match = text.match(/^\s*(?:-\s*)?skillPackId:\s*([a-z0-9][a-z0-9-]*)/)
    if (match && indent >= itemIndent - 2) return match[1]
    if (/^\s*-\s/.test(text) && indent <= itemIndent - 2) break
    if (/^\s*[\w]+:/.test(text) && indent < itemIndent - 2) break
  }
  return null
}

function keysForPath(path: string[]): string[] {
  if (!path.includes('spec') && !path.includes('metadata')) return TOP_KEYS
  if (path.includes('metadata') && !path.includes('spec')) return METADATA_KEYS
  const last = path[path.length - 1] ?? ''
  if (last === 'spec') return SPEC_KEYS
  if (last === 'mcpServers[]' || path.includes('mcpServers[]')) return MCP_KEYS
  if (last === 'skillPackRefs[]' || path.includes('skillPackRefs[]')) return REF_KEYS
  if (path.includes('spec')) return SPEC_KEYS
  return []
}

function inSection(path: string[], section: string): boolean {
  return path.some((key) => key === section || key === `${section}[]`)
}

export function createBundleManifestCompletions(catalog: SkillPackCatalogEntry[]) {
  return function bundleManifestCompletions(context: CompletionContext): CompletionResult | null {
    const line = context.state.doc.lineAt(context.pos)
    const before = line.text.slice(0, context.pos - line.from)
    const path = yamlPathAt(context.state.doc, context.pos)

    const keyValue = before.match(/^(\s*)([\w]+):(\s*)(.*)$/)
    if (keyValue) {
      const [, , key, spaceAfterColon, partial] = keyValue
      const from = context.pos - partial.length

      if (key === 'skillPackId') {
        const options = catalog
          .filter((p) => p.slug.startsWith(partial))
          .map((p) =>
            opt(p.slug, 'value', p.displayName, valueApply(spaceAfterColon, partial, p.slug)),
          )
        if (options.length) return { from, options, validFor: /^[a-z0-9-]*$/ }
      }

      if (key === 'version') {
        const packId = siblingSkillPackId(context.state.doc, line.number)
        const pack = catalog.find((p) => p.slug === packId)
        if (pack?.latestPublishedVersion != null) {
          const label = String(pack.latestPublishedVersion)
          if (label.startsWith(partial)) {
            return {
              from,
              options: [
                opt(
                  label,
                  'number',
                  'latest published',
                  valueApply(spaceAfterColon, partial, label),
                ),
              ],
              validFor: /^\d*$/,
            }
          }
        }
      }

      if (key === 'transport') {
        const options = TRANSPORTS.filter((t) => t.startsWith(partial)).map((t) =>
          opt(t, 'enum', undefined, valueApply(spaceAfterColon, partial, t)),
        )
        if (options.length) return { from, options }
      }

      if (key === 'apiVersion' && 'checkrail/v1'.startsWith(partial)) {
        return {
          from,
          options: [
            opt(
              'checkrail/v1',
              'constant',
              undefined,
              valueApply(spaceAfterColon, partial, 'checkrail/v1'),
            ),
          ],
        }
      }
      if (key === 'kind' && 'Bundle'.startsWith(partial)) {
        return {
          from,
          options: [
            opt('Bundle', 'constant', undefined, valueApply(spaceAfterColon, partial, 'Bundle')),
          ],
        }
      }
    }

    const targetItem = before.match(/^(\s*)-\s*(\w*)$/)
    if (targetItem && inSection(path, 'clientTargets')) {
      const partial = targetItem[2]
      const from = context.pos - partial.length
      const options = CLIENT_TARGET_IDS.filter((target) => target.startsWith(partial)).map(
        (target) => opt(target, 'enum'),
      )
      if (options.length) return { from, options }
    }

    const keyOnly = before.match(/^(\s*)([\w]*)$/)
    if (keyOnly && !before.includes(':')) {
      const partial = keyOnly[2]
      const from = context.pos - partial.length
      const options = keysForPath(path)
        .filter((k) => k.startsWith(partial))
        .map((k) => opt(k, 'property', undefined, keyApply(k)))
      if (options.length) return { from, options, validFor: /^\w*$/ }
    }

    const listDash = before.match(/^(\s*)-\s*$/)
    if (listDash && inSection(path, 'skillPackRefs')) {
      const pack =
        catalog.find((p) => p.latestPublishedVersion != null) ?? catalog[0]
      if (pack?.latestPublishedVersion != null) {
        const baseIndent = listDash[1]
        const nested = `${baseIndent}  `
        return {
          from: line.from,
          options: [
            {
              label: 'skill pack ref',
              type: 'snippet',
              detail: `${pack.slug} v${pack.latestPublishedVersion}`,
              apply: `${baseIndent}- skillPackId: ${pack.slug}\n${nested}version: ${pack.latestPublishedVersion}`,
            },
          ],
        }
      }
    }

    return null
  }
}

// ponytail: fails fast when run with `node --import tsx apps/admin/src/lib/bundle-manifest-completions.ts`
if (import.meta.url === new URL(process.argv[1] ?? '', 'file:').href) {
  const doc = Text.of(['  skillPackRefs:', '    - skillPackId: pr-review', '      version: '])
  if (siblingSkillPackId(doc, 3) !== 'pr-review') {
    throw new Error('siblingSkillPackId: inline list item not recognized')
  }
}
