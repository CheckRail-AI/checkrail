import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'

const ENTRYPOINT = resolve(import.meta.dirname, '../docker-entrypoint.sh')

function runEntrypoint(env: Record<string, string | undefined>): string {
  const merged: Record<string, string> = { PATH: process.env.PATH ?? '' }
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) merged[k] = v
  }
  return execFileSync(
    '/bin/sh',
    [ENTRYPOINT, process.execPath, '-e', 'process.stdout.write(process.env.DATABASE_URL ?? "")'],
    { env: merged, encoding: 'utf8' },
  )
}

test('gateway docker-entrypoint builds and URL-encodes DATABASE_URL when empty', () => {
  const url = runEntrypoint({
    DATABASE_URL: '',
    POSTGRES_USER: 'my/user',
    POSTGRES_PASSWORD: 'a/b+c=d@e%f#g',
    POSTGRES_DB: 'my db',
  })
  assert.equal(url, 'postgresql://my%2Fuser:a%2Fb%2Bc%3Dd%40e%25f%23g@postgres:5432/my%20db?schema=public')
})

test('gateway docker-entrypoint rebuilds and encodes fallback DSN when DATABASE_URL_EXPLICIT is empty', () => {
  const url = runEntrypoint({
    DATABASE_URL: 'postgresql://mcpe:a/b+c@postgres:5432/mcpe?schema=public',
    DATABASE_URL_EXPLICIT: '',
    POSTGRES_USER: 'mcpe',
    POSTGRES_PASSWORD: 'a/b+c',
    POSTGRES_DB: 'mcpe',
  })
  assert.equal(url, 'postgresql://mcpe:a%2Fb%2Bc@postgres:5432/mcpe?schema=public')
})

test('gateway docker-entrypoint preserves explicit DATABASE_URL', () => {
  const explicit = 'postgresql://ext:pw@db.internal:5432/prod?sslmode=require'
  assert.equal(
    runEntrypoint({
      DATABASE_URL: explicit,
      DATABASE_URL_EXPLICIT: '1',
      POSTGRES_PASSWORD: 'ignored',
    }),
    explicit,
  )
  assert.equal(
    runEntrypoint({
      DATABASE_URL: explicit,
      POSTGRES_PASSWORD: 'ignored',
    }),
    explicit,
  )
})
