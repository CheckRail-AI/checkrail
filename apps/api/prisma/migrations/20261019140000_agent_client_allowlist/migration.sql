-- Agent Client allowlist (#98, ADR-0019 §4). Expand-only (#55): existing orgs
-- default to off (allow all); new orgs are switched on at creation.

-- CreateEnum
CREATE TYPE "AgentClientEntryKind" AS ENUM ('client_target', 'redirect_uri', 'client_id');

-- CreateEnum
CREATE TYPE "AgentClientEntryStatus" AS ENUM ('allowed', 'pending');

-- AlterTable
ALTER TABLE "organizationSettings" ADD COLUMN "agentClientAllowlistEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "mcpClientGrant" ADD COLUMN "redirectUri" TEXT;

-- CreateTable
CREATE TABLE "agentClientAllowlistEntry" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "AgentClientEntryKind" NOT NULL,
    "value" TEXT NOT NULL,
    "status" "AgentClientEntryStatus" NOT NULL DEFAULT 'allowed',
    "label" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agentClientAllowlistEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "agentClientAllowlistEntry_organizationId_status_idx" ON "agentClientAllowlistEntry"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "agentClientAllowlistEntry_organizationId_kind_value_key" ON "agentClientAllowlistEntry"("organizationId", "kind", "value");
