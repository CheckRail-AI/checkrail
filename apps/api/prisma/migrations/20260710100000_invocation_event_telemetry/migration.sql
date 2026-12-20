-- AlterTable
ALTER TABLE "invocationEvent" ADD COLUMN "clientTarget" TEXT,
ADD COLUMN "protocolEra" TEXT,
ADD COLUMN "protocolVersion" TEXT,
ADD COLUMN "route" TEXT,
ADD COLUMN "fallbackReason" TEXT;

-- CreateIndex
CREATE INDEX "invocationEvent_organizationId_clientTarget_startedAt_idx" ON "invocationEvent"("organizationId", "clientTarget", "startedAt");
