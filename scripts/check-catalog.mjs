#!/usr/bin/env node
// Asks every vendor-hosted MCP server in the Marketplace catalog to initialize, with no
// credentials, and fails naming each one that no longer answers as its entry says.
// A sign-in challenge is the healthy answer from a server that needs one.
// Usage: node scripts/check-catalog.mjs [slug...]   CI: .github/workflows/catalog.yml.
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
// Node strips the types, so this runs without npm install.
import { CONNECTORS } from '../apps/api/src/marketplace/catalog.ts'

const TIMEOUT_MS = 10_000
const MAX_BODY = 64 * 1024
/** Waits before the second and third try, so a restart or a short outage is not reported. */
const RETRY_WAITS_MS = [10_000, 30_000]

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'catalog-check', version: '1.0.0' } },
})

const isEventStream = (res) => /^text\/event-stream\b/i.test(res.headers.get('content-type') ?? '')

/** The initialize reply, from a JSON body or an event stream the server may hold open. */
async function readReply(res) {
  const sse = isEventStream(res)
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of res.body ?? []) {
    text += decoder.decode(chunk, { stream: true })
    const candidates = sse ? [...text.matchAll(/^data: ?(.*)\r?\n/gm)].map((m) => m[1]) : [text]
    for (const candidate of candidates) {
      try {
        const message = JSON.parse(candidate)
        if (message?.jsonrpc === '2.0' && (message.result || message.error)) return message
      } catch {
        // Not complete yet, or not JSON.
      }
    }
    if (text.length > MAX_BODY) break
  }
  return null
}

/** One try: `{ ok, detail }`, plus `retry` when the failure may pass on its own. */
// ponytail: a 401 proves the host answers, not that the path is right, because some vendors
// challenge every path. Upgrade path: also read the server's protected-resource metadata.
export async function probe(entry, fetchFn = fetch) {
  const sse = entry.transport === 'sse'
  try {
    const res = await fetchFn(entry.url, {
      method: sse ? 'GET' : 'POST',
      headers: sse ? { accept: 'text/event-stream' } : { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      ...(sse ? {} : { body: INITIALIZE }),
      redirect: 'manual', // the gateway does not follow redirects either
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const { status } = res
    const done = async (result) => {
      await res.body?.cancel().catch(() => {})
      return result
    }
    if (status === 401 && entry.signIn !== 'none') return done({ ok: true, detail: 'asks for sign-in (HTTP 401)' })
    if (status === 401) return done({ ok: false, detail: 'now asks for sign-in (HTTP 401), but the entry says it needs none' })
    // A bot wall also answers 403, and says so; a missing API key does not.
    if (status === 403 && entry.signIn === 'headers' && !res.headers.has('cf-mitigated')) return done({ ok: true, detail: 'asks for its API key (HTTP 403)' })
    if (status === 403) return done({ ok: false, detail: 'refused the request (HTTP 403); it may be blocking this network' })
    if (status >= 300 && status < 400) return done({ ok: false, detail: `redirects (HTTP ${status}) to ${res.headers.get('location')?.slice(0, 200) ?? 'an unnamed address'}; the gateway does not follow redirects` })
    if (status === 404 || status === 410) return done({ ok: false, detail: `nothing at this address (HTTP ${status})` })
    if (status === 429) return done({ ok: false, retry: true, detail: 'rate limited (HTTP 429)' })
    if (status >= 500) return done({ ok: false, retry: true, detail: `server error (HTTP ${status})` })
    if (!res.ok) return done({ ok: false, detail: `unexpected answer (HTTP ${status})` })
    if (sse) {
      return done(isEventStream(res) ? { ok: true, detail: 'opens an event stream' } : { ok: false, detail: `HTTP ${status}, but not an event stream` })
    }
    const reply = await readReply(res)
    if (reply?.result?.protocolVersion) return { ok: true, detail: 'answers MCP initialize' }
    if (reply?.error) return { ok: false, detail: `refused MCP initialize: ${String(reply.error.message ?? 'no reason given').slice(0, 200)}` }
    return { ok: false, detail: `HTTP ${status}, but not an MCP answer` }
  } catch (error) {
    if (error?.name === 'TimeoutError') return { ok: false, retry: true, detail: `no answer within ${TIMEOUT_MS / 1000}s` }
    // A host with several addresses fails with an AggregateError whose own message is empty.
    const cause = error?.cause
    return { ok: false, retry: true, detail: `could not connect: ${cause?.code || cause?.message || cause?.errors?.[0]?.code || error?.message || error}` }
  }
}

export async function check(entry, { fetchFn = fetch, waits = RETRY_WAITS_MS } = {}) {
  let result = await probe(entry, fetchFn)
  let tries = 1
  for (const ms of waits) {
    if (!result.retry) break
    await new Promise((resolve) => setTimeout(resolve, ms))
    result = await probe(entry, fetchFn)
    tries++
  }
  return { slug: entry.slug, name: entry.name, url: entry.url, ok: result.ok, detail: result.ok || tries === 1 ? result.detail : `${result.detail}, after ${tries} tries` }
}

// Vendor text (a Location header, an error message) goes into both formats below.
const oneLine = (s) => s.replace(/[\r\n]+/g, ' ')
const annotation = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const cell = (s) => oneLine(s).replace(/[&<>|`[\]\\@]/g, (c) => `&#${c.charCodeAt(0)};`)

export function report(results, skipped) {
  const failed = results.filter((r) => !r.ok)
  const headline = `${results.length - failed.length} of ${results.length} catalog addresses answer as expected`
  const note = skipped.length ? `Not checked, because CheckRail's connector-host serves them: ${skipped.join(', ')}` : ''
  return {
    failed,
    log: [
      ...results.map((r) => oneLine(`${r.ok ? 'ok  ' : 'FAIL'} ${r.slug}: ${r.detail} (${r.url})`)),
      ...(note ? [note] : []),
      headline,
    ].join('\n'),
    annotations: failed.map((r) => `::error file=apps/api/src/marketplace/catalog.ts::${annotation(`${r.name} (${r.slug}): ${r.detail}. ${r.url}`)}`),
    summary: [
      `### ${headline}`,
      ...(failed.length ? ['', '| Service | Why it failed | Address |', '| --- | --- | --- |', ...failed.map((r) => `| ${cell(`${r.name} (${r.slug})`)} | ${cell(r.detail)} | ${cell(r.url)} |`)] : []),
      ...(note ? ['', note] : []),
      '',
    ].join('\n'),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const wanted = process.argv.slice(2)
  const unknown = wanted.filter((slug) => !CONNECTORS.some((c) => c.slug === slug))
  if (unknown.length) {
    console.error(`Not in the catalog: ${unknown.join(', ')}`)
    process.exit(2)
  }
  const entries = CONNECTORS.filter((c) => !wanted.length || wanted.includes(c.slug))
  const results = await Promise.all(entries.filter((c) => !c.hosted).map((c) => check(c)))
  const { failed, log, annotations, summary } = report(results, entries.filter((c) => c.hosted).map((c) => c.slug))
  console.log(log)
  if (process.env.GITHUB_ACTIONS) for (const line of annotations) console.log(line)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  if (failed.length) process.exitCode = 1
}
