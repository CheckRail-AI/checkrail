import { createCatalogRecorder } from '@checkrail-ai/mcp-governance/catalog-store'
import { prisma } from './db.js'

/** Tool catalog capture (ADR-0015): best effort, never fails or delays a proxied call. */
export const toolCatalog = createCatalogRecorder(prisma)
