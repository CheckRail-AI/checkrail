-- Connectors: org-level remote MCP servers outside the manifest (#114, ADR-0022).
-- Expand-only (#55): new tables and a nullable column. The one-time backfill
-- runs at API boot (src/lib/connectors.ts) and stamps connectorsBackfilledAt.

-- CreateEnum
CREATE TYPE "McpServerStatus" AS ENUM ('draft', 'in_review', 'enabled', 'disabled');

-- CreateEnum
CREATE TYPE "McpServerTransport" AS ENUM ('http', 'sse');

-- CreateEnum
CREATE TYPE "McpServerAuthType" AS ENUM ('none', 'oauth');

-- CreateEnum
CREATE TYPE "McpServerAccessTarget" AS ENUM ('team', 'all_members');

-- AlterTable
-- Existing rows stay NULL (backfill pending); the default stamps orgs created from now on.
ALTER TABLE "organizationSettings" ADD COLUMN     "connectorsBackfilledAt" TIMESTAMP(3);
ALTER TABLE "organizationSettings" ALTER COLUMN "connectorsBackfilledAt" SET DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "mcpServer" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "url" TEXT NOT NULL,
    "transport" "McpServerTransport" NOT NULL,
    "authType" "McpServerAuthType" NOT NULL DEFAULT 'none',
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "McpServerStatus" NOT NULL DEFAULT 'draft',
    "createdByActorType" "AuditActorType" NOT NULL DEFAULT 'member',
    "createdByMemberId" TEXT,
    "createdByOauthClientId" TEXT,
    "enabledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mcpServer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcpServerAccess" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mcpServerId" TEXT NOT NULL,
    "targetType" "McpServerAccessTarget" NOT NULL,
    "targetId" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcpServerAccess_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mcpServer_organizationId_status_idx" ON "mcpServer"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "mcpServer_organizationId_slug_key" ON "mcpServer"("organizationId", "slug");

-- CreateIndex
CREATE INDEX "mcpServerAccess_organizationId_targetType_targetId_idx" ON "mcpServerAccess"("organizationId", "targetType", "targetId");

-- CreateIndex
CREATE UNIQUE INDEX "mcpServerAccess_mcpServerId_targetType_targetId_key" ON "mcpServerAccess"("mcpServerId", "targetType", "targetId");

-- AddForeignKey
ALTER TABLE "mcpServerAccess" ADD CONSTRAINT "mcpServerAccess_mcpServerId_fkey" FOREIGN KEY ("mcpServerId") REFERENCES "mcpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

