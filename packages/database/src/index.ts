import 'dotenv/config'
import type { Scalars } from '@prisma/orm-postgres/components/runtime'
import postgres from '@prisma/orm-postgres/runtime'
import { contractFromJson } from '@prisma/orm-postgres/static'
import type { Contract, Models } from './generated/contract.js'
import contractJson from './generated/contract.json' with { type: 'json' }

export { and, or } from '@prisma/orm-postgres/orm-client'
export type { Models }

/** What a connector's definition needs. Decoding every column of every row is what costs time in a list. */
export const CONNECTOR_FIELDS = ['slug', 'name', 'url', 'transport', 'authType', 'scopes', 'headerNames', 'status'] as const
export type ConnectorRow = Pick<Models.public_McpServer, (typeof CONNECTOR_FIELDS)[number]>
export type OrganizationCommercial = Scalars<Models.public_OrganizationCommercial>

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is required')

/** Prisma 8: the gateway, and the parts of the API that moved. Migrations stay on Prisma 7 (docs/migrations.md). */
export const db = postgres({
  contract: contractFromJson<Contract>(contractJson),
  url,
  log: {
    info: (event) => console.info(event),
    // Prisma 8 signs a database it migrates. Prisma 7 migrates this one, so a missing signature is expected.
    warn: (event) => {
      if ((event as { code?: string }).code !== 'CONTRACT.SIGNATURE_MISSING') console.warn(event)
    },
    error: (event) => console.error(event),
  },
})

export const orm = db.orm.public

/** A Prisma 7 `String[]` column allows NULL, which Prisma 7 itself read as an empty list. */
export const textList = (value: readonly (string | null)[] | null): string[] => (value ?? []).filter((v) => v !== null)

/** Parameter types for `prepared`. */
export const text = { codecId: 'pg/text@1' } as const
export const texts = { codecId: 'pg/text@1', many: { elementNullable: false } } as const

/**
 * A query built once and only bound per call: `prepared(db.prepare({ id: text }, (p) => ….prepared.first()))`.
 * For the reads every MCP call makes, where building the query costs more than running it. Nothing is
 * prepared on the server, so a transaction-mode pooler is fine.
 */
export const prepared =
  <P, R>(statement: Promise<{ query(target: ReturnType<typeof db.runtime>, params: P): R }>) =>
  async (params: P): Promise<Awaited<R>> =>
    await (await statement).query(db.runtime(), params)
