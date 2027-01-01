import { createCatalogRecorder } from '@checkrail-ai/mcp-governance/catalog-store'
import { catalogStore } from '@checkrail-ai/database/governance'

/** Tool catalog capture (ADR-0015): best effort, never fails or delays a proxied call. */
export const toolCatalog = createCatalogRecorder(catalogStore)
