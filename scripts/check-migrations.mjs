#!/usr/bin/env node
// Fails on a migration that breaks the code still serving while it applies
// (docs/migrations.md). A statement that is safe anyway, like dropping a
// column no deployed release reads, takes a `-- migration-safe: <why>` comment on
// the line above it. The comment covers one unsafe change, so a statement with two
// must be split. CI: .github/workflows/migrations.yml.
import { readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const MIGRATIONS = new URL('../apps/api/prisma/migrations/', import.meta.url)

/** Reasons a migration is unsafe, one per statement or ALTER TABLE clause. */
// ponytail: a regex scan of plain DDL, not a SQL parser. It does not see data loss
// (UPDATE, DELETE) or a new query that needs the new schema, so review still reads
// every migration. Upgrade path: a Postgres parser such as squawk.
export function findUnsafe(sql) {
  // Comments and strings go first, so a `;` or keyword inside one means nothing. A
  // quoted name keeps its text but cannot match a keyword: "rename" becomes _rename_.
  const masked = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (m) => {
    if (/^--\s*migration-safe:\s*\S/.test(m)) return ' @safe '
    if (m[0] === '-' || m[0] === '/') return ' '
    return m[0] === "'" ? "''" : `_${m.slice(1, -1).replace(/\W/g, '_')}_`
  })
  const problems = []
  for (const raw of masked.split(';')) {
    const statement = raw.replace(/@safe/g, ' ').replace(/\s+/g, ' ').trim()
    const found = []
    const flag = (why) => found.push(`${why}: ${statement}`)
    if (/^(DROP (TABLE|TYPE)|TRUNCATE)\b/i.test(statement)) flag('drops a table or type')
    if (/^ALTER\b.*\bRENAME\b/i.test(statement)) flag('renames')
    const alterTable = statement.match(/^ALTER TABLE (IF EXISTS )?(ONLY )?\S+ (.*)$/i)
    // A comma inside parentheses, as in DECIMAL(65,30), does not end a clause.
    for (const clause of alterTable?.[3].split(/,(?![^()]*\))/).map((c) => c.trim()) ?? []) {
      if (/^DROP\b(?! CONSTRAINT)/i.test(clause)) flag('drops a column')
      if (/^ALTER (COLUMN )?\S+ SET NOT NULL/i.test(clause)) flag('sets NOT NULL')
      if (/^ALTER (COLUMN )?\S+ (SET DATA )?TYPE\b/i.test(clause)) flag('changes a column type')
      if (/^ADD\b(?! (CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b)/i.test(clause)
        && /\bNOT NULL\b/i.test(clause) && !/\bDEFAULT\b/i.test(clause)) flag('adds NOT NULL without a default')
    }
    if (!raw.includes('@safe') || found.length > 1) problems.push(...found)
  }
  return problems
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dirs = readdirSync(MIGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  const problems = dirs.flatMap((dir) =>
    findUnsafe(readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS), 'utf8')).map((p) => `${dir}: ${p}`))
  for (const problem of problems) console.error(problem)
  if (problems.length) {
    console.error('\nThe code still serving must work against the new schema: docs/migrations.md.')
    process.exit(1)
  }
  console.log(`${dirs.length} migrations checked`)
}
