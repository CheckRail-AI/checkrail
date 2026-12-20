-- Org endpoint authorization server (#96, ADR-0019). Expand-only (#55).

-- AlterEnum
ALTER TYPE "McpResourceKind" ADD VALUE 'gateway';

-- AlterTable
ALTER TABLE "mcpOAuthClient" ADD COLUMN "clientSecretHash" TEXT,
ADD COLUMN "organizationId" TEXT;

-- CreateIndex
CREATE INDEX "mcpOAuthClient_organizationId_idx" ON "mcpOAuthClient"("organizationId");
