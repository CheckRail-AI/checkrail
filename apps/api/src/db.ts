import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/client.js'
import { env } from './env.js'
import {
  assertCanEnroll,
  ensureTrialCommercial,
  lockCommercialForEnrollment,
  withEnrollmentLock,
} from './lib/commercial.js'

const adapter = new PrismaPg({ connectionString: env.databaseUrl })

// Up to 512 file digests per version, wanted by few reads: those ask with `omit: { skillManifest: false }` or `select`.
const base = new PrismaClient({ adapter, omit: { skillPackVersion: { skillManifest: true } } }) as unknown as PrismaClient

function memberWhereFromUpdateMany(where: { id?: string; organizationId?: string }) {
  return {
    ...(where.id ? { id: where.id } : {}),
    ...(where.organizationId ? { organizationId: where.organizationId } : {}),
  }
}

export const prisma = base.$extends({
  query: {
    member: {
      async create({ args, query }) {
        const organizationId = args.data.organizationId as string
        // Org bootstrap: Better Auth inserts the creator's member before afterCreate.
        if ((await base.member.count({ where: { organizationId } })) === 0) {
          await ensureTrialCommercial(base, organizationId)
        }
        return withEnrollmentLock(base, organizationId, { additionalSeats: 1 }, (tx) =>
          tx.member.create(args),
        )
      },
      async update({ args, query }) {
        if (args.data.active !== true) return query(args)
        const where = args.where as { id?: string }
        if (!where.id) return query(args)

        const member = await base.member.findUnique({ where: { id: where.id } })
        if (!member || member.active) return query(args)

        return withEnrollmentLock(base, member.organizationId, { additionalSeats: 1 }, (tx) =>
          tx.member.update(args),
        )
      },
      async updateMany({ args, query }) {
        if (args.data.active !== true) return query(args)

        const where = args.where as { id?: string; organizationId?: string }
        const pending = await base.member.findMany({
          where: { ...memberWhereFromUpdateMany(where), active: false },
        })
        if (pending.length === 0) return query(args)

        const pendingByOrg = new Map<string, number>()
        for (const member of pending) {
          pendingByOrg.set(
            member.organizationId,
            (pendingByOrg.get(member.organizationId) ?? 0) + 1,
          )
        }

        return base.$transaction(async (tx) => {
          for (const [organizationId, count] of pendingByOrg) {
            await lockCommercialForEnrollment(tx, organizationId)
            await assertCanEnroll(tx, organizationId, { additionalSeats: count })
          }
          return tx.member.updateMany(args)
        })
      },
    },
  },
}) as unknown as PrismaClient

export { base as prismaBase }
