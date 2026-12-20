import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findUnsafe } from './check-migrations.mjs'

test('flags what breaks the code still serving', () => {
  for (const sql of [
    'DROP TABLE "user";',
    'DROP TABLE IF EXISTS "user";',
    'DROP TYPE "Role";',
    'TRUNCATE "user";',
    'ALTER TABLE "user" DROP COLUMN "email";',
    'alter table "user" drop "email";',
    'ALTER TABLE "user" RENAME COLUMN "a" TO "b";',
    'ALTER TABLE "user" RENAME TO "person";',
    'ALTER TYPE "Role" RENAME VALUE \'a\' TO \'b\';',
    'ALTER TABLE "user" ADD COLUMN "a" TEXT NOT NULL;',
    'ALTER TABLE "user" ADD "a" TEXT NOT NULL;',
    'ALTER TABLE "user" ADD COLUMN "a" TEXT, ADD COLUMN "b" DECIMAL(65,30) NOT NULL;',
    'ALTER TABLE "user" ADD COLUMN "a" TEXT NOT NULL DEFAULT \'x\', ADD COLUMN "b" TEXT NOT NULL;',
    'ALTER TABLE "user" ALTER COLUMN "a" SET NOT NULL;',
    'ALTER TABLE "user" ALTER COLUMN "a" TYPE INTEGER;',
    'ALTER TABLE "user" ALTER COLUMN "a" SET DATA TYPE INTEGER;',
  ]) assert.equal(findUnsafe(sql).length, 1, sql)
})

test('allows expand-only changes', () => {
  for (const sql of [
    'CREATE TABLE "a" ("id" TEXT NOT NULL, CONSTRAINT "a_pkey" PRIMARY KEY ("id"));',
    'ALTER TABLE "user" ADD COLUMN "a" TEXT;',
    'ALTER TABLE "user" ADD COLUMN "a" TEXT NOT NULL DEFAULT \'x\';',
    'ALTER TABLE "user" ADD COLUMN "a" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[], ADD COLUMN "b" TEXT;',
    'ALTER TABLE "user" ALTER COLUMN "a" DROP NOT NULL;',
    'ALTER TABLE "user" ADD CONSTRAINT "c" FOREIGN KEY ("a") REFERENCES "b"("id") ON DELETE CASCADE;',
    'ALTER TABLE "user" DROP CONSTRAINT "c";',
    'ALTER TYPE "Role" ADD VALUE \'agent\';',
    'CREATE INDEX "i" ON "user"("a");',
    'ALTER TABLE "user" ADD COLUMN "rename" TEXT;',
    'ALTER TABLE "user" ADD COLUMN "a" TEXT DEFAULT \'DROP TABLE x; RENAME\';',
    '-- DROP TABLE "user"; a comment isn\'t a statement\nCREATE INDEX "i" ON "user"("a");',
  ]) assert.deepEqual(findUnsafe(sql), [], sql)
})

test('a migration-safe comment covers only the statement below it', () => {
  const sql = `-- migration-safe: nothing has read this since v0.9
ALTER TABLE "user" DROP COLUMN "old";
ALTER TABLE "user" DROP COLUMN "newer";`
  assert.equal(findUnsafe(sql).length, 1)
  assert.match(findUnsafe(sql)[0], /_newer_/)
  assert.equal(findUnsafe('-- migration-safe:\nDROP TABLE "a";').length, 1, 'a reason is required')
  assert.deepEqual(findUnsafe('-- migration-safe: reviewed\nDROP TABLE "a";'), [])
  const twoChanges = `-- migration-safe: only meant for "old"
ALTER TABLE "user" DROP COLUMN "old", DROP COLUMN "newer";`
  assert.equal(findUnsafe(twoChanges).length, 2, 'it cannot hide a second unsafe change')
  const twoComments = `ALTER TABLE "user"
-- migration-safe: first
DROP COLUMN "old",
-- migration-safe: second
DROP COLUMN "newer";`
  assert.equal(findUnsafe(twoComments).length, 2, 'more comments do not cover more changes')
})
