-- Tool catalog capture (#40, ADR-0015). Expand-only (#55): new tables only.

-- CreateEnum
CREATE TYPE "McpToolCatalogChangeType" AS ENUM ('tool_added', 'tool_removed', 'description_changed', 'schema_changed');

-- CreateTable
CREATE TABLE "mcpToolCatalogEntry" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mcpServerId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "descriptionHash" TEXT NOT NULL,
    "schemaHash" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "inputSchema" JSONB NOT NULL,
    "readOnlyHint" BOOLEAN,
    "destructiveHint" BOOLEAN,
    "proxyMode" "ProxyMode",
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiredAt" TIMESTAMP(3),

    CONSTRAINT "mcpToolCatalogEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcpToolCatalogChange" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mcpServerId" TEXT NOT NULL,
    "changeType" "McpToolCatalogChangeType" NOT NULL,
    "toolName" TEXT NOT NULL,
    "beforeEntryId" TEXT,
    "afterEntryId" TEXT,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acknowledgedAt" TIMESTAMP(3),
    "acknowledgedByMemberId" TEXT,

    CONSTRAINT "mcpToolCatalogChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcpToolCatalogEntry_organizationId_mcpServerId_toolName_des_key" ON "mcpToolCatalogEntry"("organizationId", "mcpServerId", "toolName", "descriptionHash", "schemaHash");

-- CreateIndex
CREATE INDEX "mcpToolCatalogEntry_organizationId_mcpServerId_retiredAt_idx" ON "mcpToolCatalogEntry"("organizationId", "mcpServerId", "retiredAt");

-- CreateIndex
CREATE INDEX "mcpToolCatalogChange_organizationId_acknowledgedAt_detected_idx" ON "mcpToolCatalogChange"("organizationId", "acknowledgedAt", "detectedAt");

-- CreateIndex
CREATE INDEX "mcpToolCatalogChange_organizationId_mcpServerId_detectedAt_idx" ON "mcpToolCatalogChange"("organizationId", "mcpServerId", "detectedAt");
