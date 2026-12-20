#!/usr/bin/env node
/** Seed a published demo SkillPack blob for local dogfood (task 07/11 slice). */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma } from '../src/db.js'
import { publishedBlobKey, writeBlob } from '../src/lib/blob-store.js'
import { buildPackArchiveFromDir } from '../src/skill-pack-ingest/index.js'

const repoRoot = join(fileURLToPath(import.meta.url), '../../../..')
const packRoot = join(repoRoot, 'fixtures/skill-packs/demo-pack')
const orgSlug = process.env.ORG_SLUG ?? 'acme-dev'

async function main() {
  const org = await prisma.organization.findFirst({ where: { slug: orgSlug } })
  if (!org) {
    console.error(`Organization slug "${orgSlug}" not found — run seed-local-dev.sh first`)
    process.exit(1)
  }

  const archive = await buildPackArchiveFromDir(packRoot)
  const blobKey = publishedBlobKey(org.id, 'demo-pack', 1, archive.contentHash)
  await writeBlob(blobKey, archive.bytes)

  let pack = await prisma.skillPack.findFirst({
    where: { organizationId: org.id, slug: 'demo-pack' },
  })
  if (!pack) {
    pack = await prisma.skillPack.create({
      data: {
        organizationId: org.id,
        slug: 'demo-pack',
        displayName: 'Demo pack',
        description: 'Fixture SkillPack for local dogfood',
      },
    })
  }

  const existing = await prisma.skillPackVersion.findUnique({
    where: { skillPackId_version: { skillPackId: pack.id, version: 1 } },
  })
  if (existing?.status === 'published') {
    console.log(`demo-pack v1 already published (${existing.id})`)
    return
  }

  await prisma.skillPackVersion.upsert({
    where: { skillPackId_version: { skillPackId: pack.id, version: 1 } },
    create: {
      skillPackId: pack.id,
      version: 1,
      source: 'upload',
      sourceRef: { uploadFilename: 'demo-pack.zip' },
      contentHash: archive.contentHash,
      blobKey,
      byteSize: archive.byteSize,
      fileCount: archive.fileCount,
      entrypoint: 'SKILL.md',
      skillName: 'demo-pack',
      status: 'published',
      publishedAt: new Date(),
    },
    update: {
      contentHash: archive.contentHash,
      blobKey,
      byteSize: archive.byteSize,
      fileCount: archive.fileCount,
      status: 'published',
      publishedAt: new Date(),
    },
  })

  console.log(`Seeded published demo-pack v1 (${archive.contentHash}, ${archive.byteSize} bytes)`)
}

main()
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
