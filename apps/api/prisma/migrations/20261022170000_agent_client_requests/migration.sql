-- AI tool requests (#117): blocked entries, Team-scoped approval, Member requests. Expand-only (#55).

-- CreateEnum
CREATE TYPE "AgentClientRequestDecision" AS ENUM ('approved', 'approved_for_teams', 'blocked');

-- AlterEnum
ALTER TYPE "AgentClientEntryStatus" ADD VALUE 'blocked';

-- AlterTable
ALTER TABLE "agentClientAllowlistEntry" ADD COLUMN     "teamIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "agentClientAccessRequest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "reason" TEXT,
    "openKey" TEXT,
    "decision" "AgentClientRequestDecision",
    "decidedAt" TIMESTAMP(3),
    "decidedByMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agentClientAccessRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agentClientAccessRequest_openKey_key" ON "agentClientAccessRequest"("openKey");

-- CreateIndex
CREATE INDEX "agentClientAccessRequest_organizationId_decidedAt_idx" ON "agentClientAccessRequest"("organizationId", "decidedAt");

-- CreateIndex
CREATE INDEX "agentClientAccessRequest_memberId_idx" ON "agentClientAccessRequest"("memberId");

-- AddForeignKey
ALTER TABLE "agentClientAccessRequest" ADD CONSTRAINT "agentClientAccessRequest_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "agentClientAllowlistEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

