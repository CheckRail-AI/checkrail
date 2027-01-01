# Database migrations

Migrations are **expand-only**. Read this before you write or review one.

## Why

The api runs `prisma migrate deploy` when it starts, before it listens: the `start`
script in [`apps/api/package.json`](../apps/api/package.json) does it, and so does the
image's [`docker-entrypoint.sh`](../apps/api/docker-entrypoint.sh). A rolling deploy then
looks like this:

1. The new api container migrates, then listens.
2. Its health check passes, it takes traffic, and the old api container stops.
3. Gateway and admin deploy at the same time, not after the api. The gateway reads the
   same schema.

So **old code runs against the new schema**: the old api and gateway until they are
replaced, and any older commit you roll back to. Every migration must work with the
release before it. **New gateway code can also run against the old schema** until the
api finishes migrating, because nothing orders the deploys. If new gateway code needs a
migration, merge the migration first and the gateway change in a later PR.

## Two Prisma versions

The api owns the schema and every migration, on Prisma 7. Queries are moving to Prisma 8,
which never migrates: the gateway uses it for all of them and the api for some. Its client is
in `packages/database`, where `npm -w @checkrail-ai/database run db:generate` turns the same
`schema.prisma` into the contract the client is typed against. After a schema change, run
`db:generate` in both `@checkrail-ai/api` and `@checkrail-ai/database`. While the api has both
clients it has two connection pools, of up to 10 connections each. Do not run Prisma 8's `db migrate`, `db update` or `db sign`
against this database.

## The rule

Check this when you write or review a migration (expand/contract):

- add columns **nullable** or with a default; never `NOT NULL` without a default
- backfill in a separate release from the read
- never rename: add the new column, dual-write, drop in a later release
- never drop a column or table in the same release that stops using it
- a new enum value or a dropped `NOT NULL` is safe until new code writes one: older code
  errors on that row, so after that a rollback needs a fix-forward instead
- keep it short: the api has to migrate and boot within its health-check budget. Run a
  long backfill outside the migration
- if a partly applied file would hurt, wrap it in `BEGIN;` … `COMMIT;`, because Prisma
  does not run a migration file atomically

[`migrations.yml`](../.github/workflows/migrations.yml) runs
[`scripts/check-migrations.mjs`](../scripts/check-migrations.mjs) and fails a PR on the
obvious breaks: dropping a column, table or type, renaming, `NOT NULL` without a default,
`SET NOT NULL` and changing a column type. To drop a column nothing deployed reads any
more, put `-- migration-safe: <why>` on the line above the statement. It covers one
unsafe change, so split a statement that has two. The guard reads only DDL, so review
still has to catch data changes and anything else it cannot see.

## When a migration fails

The new api container exits before it listens, so its health check fails and the old
api keeps serving (with a rolling deploy). Statements before the failure **stay
applied**, and Prisma records the failure, so every later `migrate deploy` stops with
`P3009`. That includes the running api if it restarts, because `start` migrates.

1. Connect to the database and undo whatever the failed migration applied.
2. Mark it rolled back, with `DATABASE_URL` pointing at that database:

   ```bash
   npm -w @checkrail-ai/api exec -- prisma migrate resolve --rolled-back <migration_name>
   ```

3. Ship the fixed migration, or a revert.
