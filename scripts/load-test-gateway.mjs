#!/usr/bin/env node
/** Task 08.10 — 100 concurrent tools/call against cloud gateway (HTTP upstream). */
import { spawn } from 'node:child_process'

const gateway = process.env.GATEWAY ?? 'http://localhost:3002'
const orgSlug = process.env.ORG_SLUG
const access = process.env.ACCESS_TOKEN
const serverId = process.env.MCP_SERVER_ID ?? 'mock'
const concurrency = Number(process.env.CONCURRENCY ?? 100)

if (!orgSlug || !access) {
  console.error('usage: ORG_SLUG=... ACCESS_TOKEN=... node scripts/load-test-gateway.mjs')
  process.exit(1)
}

const url = `${gateway.replace(/\/$/, '')}/${orgSlug}/${serverId}`
const body = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'echo', arguments: {} },
})

async function oneCall(i) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${access}`,
      'content-type': 'application/json',
    },
    body: body.replace('"id":1', `"id":${i}`),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json()
  if (json.error) throw new Error(JSON.stringify(json.error))
}

const start = performance.now()
const results = await Promise.allSettled(
  Array.from({ length: concurrency }, (_, i) => oneCall(i + 1)),
)
const elapsed = performance.now() - start
const ok = results.filter((r) => r.status === 'fulfilled').length
const fail = results.filter((r) => r.status === 'rejected').length

console.log(
  JSON.stringify({
    url,
    concurrency,
    ok,
    fail,
    elapsedMs: Math.round(elapsed),
    rps: Math.round((ok / elapsed) * 1000),
  }),
)

if (fail > 0) process.exit(1)
