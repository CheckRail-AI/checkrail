-- Verified client attribution on InvocationEvent (#96, ADR-0019 §5). Expand-only (#55).

-- AlterTable
ALTER TABLE "invocationEvent" ADD COLUMN "oauthClientId" TEXT,
ADD COLUMN "grantId" TEXT;

-- CreateIndex
CREATE INDEX "invocationEvent_organizationId_oauthClientId_startedAt_idx" ON "invocationEvent"("organizationId", "oauthClientId", "startedAt");
