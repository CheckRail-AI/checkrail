import { AsyncLocalStorage } from 'node:async_hooks'
import { registerHooks } from 'node:module'

/**
 * Env-only vendor servers (ADR-0027 §5). Mailgun, Brave Search and Postmark read their key from
 * env into a module constant, so one process could only ever serve one org. These load-time
 * edits make each read the credential of the request being served instead.
 *
 * Every edit names the exact text and how often it appears; a vendor release that moves it fails
 * module load (and the tests), never a silent fallback to env. This is the notice Apache-2.0 §4(b)
 * asks for: these files are modified at load, as listed here. Upgrade path: each vendor accepts
 * credentials as a parameter (upstream PRs), then its entry here goes.
 */

/** The credential fields of the request in flight, set by the handler around each request. */
export const requestCredential = new AsyncLocalStorage<Record<string, string>>()

const READ = Symbol.for('checkrail.connector-host.credential')
;(globalThis as Record<symbol, unknown>)[READ] = (name: string, fallback?: string) => {
  const value = requestCredential.getStore()?.[name] ?? fallback
  if (value === undefined) throw new Error(`connector-host: no ${name} for this request`)
  return value
}
/** Source text that reads one credential field at call time. */
const read = (name: string, fallback?: string) =>
  `globalThis[Symbol.for('checkrail.connector-host.credential')](${JSON.stringify(name)}${fallback === undefined ? '' : `, ${JSON.stringify(fallback)}`})`
/** `null` stands for "absent": Postmark falls back to its own handling (e.g. a `from` argument). */
const readOptional = (name: string) => `(${read(name, '')} || undefined)`

type Edit = [from: string | RegExp, to: string, count: number]

export const PATCHES: Record<string, Edit[]> = {
  '/@mailgun/mcp-server/dist/api.js': [
    ['Buffer.from(`api:${MAILGUN_API_KEY}`)', `Buffer.from(\`api:\${${read('mailgun.key')}}\`)`, 1],
    ['hostname: MAILGUN_API_HOSTNAME,', `hostname: ${read('mailgun.host')},`, 1],
  ],
  '/@brave/brave-search-mcp-server/dist/config.js': [
    // No .env from the working directory.
    ['dotenv.config({ debug: false, quiet: true });', '', 1],
  ],
  '/@brave/brave-search-mcp-server/dist/BraveAPI/request.js': [
    ["'X-Subscription-Token': config.braveApiKey,", `'X-Subscription-Token': ${read('brave.key')},`, 1],
  ],
  '/@activecampaign/postmark-mcp/index.js': [
    ["import 'dotenv/config';", '', 1],
    ['const serverToken = process.env.POSTMARK_SERVER_TOKEN;', '', 1],
    ["'X-Postmark-Server-Token': serverToken,", `'X-Postmark-Server-Token': ${read('postmark.token')},`, 1],
    ['const defaultSender = process.env.DEFAULT_SENDER_EMAIL;', '', 1],
    [/\bdefaultSender\b/g, readOptional('postmark.sender'), 6],
    ['const defaultMessageStream = process.env.DEFAULT_MESSAGE_STREAM;', '', 1],
    [/\bdefaultMessageStream\b/g, `(${read('postmark.stream', 'outbound')})`, 10],
    // It would exit this process: on import (main with no token) and on any uncaught error.
    ["process.on('uncaughtException',", "((..._) => {})('uncaughtException',", 1],
    ["process.on('unhandledRejection',", "((..._) => {})('unhandledRejection',", 1],
    ['main().catch(', 'export { registerTools };\nvoid Promise.resolve().catch(', 1],
  ],
}

export function applyEdits(file: string, source: string, edits: Edit[]): string {
  for (const [from, to, count] of edits) {
    const found = typeof from === 'string' ? source.split(from).length - 1 : (source.match(from) ?? []).length
    if (found !== count) throw new Error(`connector-host patch for ${file}: expected ${count} × ${from}, found ${found}; re-check the vendor release`)
    source = typeof from === 'string' ? source.replaceAll(from, to) : source.replace(from, to)
  }
  return source
}

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context)
    const file = Object.keys(PATCHES).find((f) => url.endsWith(f))
    if (!file || result.source == null) return result
    return { ...result, source: applyEdits(file, String(result.source), PATCHES[file]!) }
  },
})
