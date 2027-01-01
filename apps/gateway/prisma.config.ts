import { defineConfig, postgres15, postgresDriver, prisma7Schema } from '@prisma/orm-postgres/config'
import { definePrismaConfig } from 'prisma/config'

// The API's Prisma 7 schema is the only source: Prisma 7 keeps owning migrations (docs/migrations.md),
// and this only emits the contract the gateway's Prisma 8 client is typed and checked against.
export default definePrismaConfig({
  orm: defineConfig({
    contract: prisma7Schema('../api/prisma/schema.prisma', { requiredCapabilities: [...postgres15, ...postgresDriver] }),
    output: 'src/generated',
  }),
})
