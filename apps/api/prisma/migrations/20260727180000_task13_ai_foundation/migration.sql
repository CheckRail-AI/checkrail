-- AlterTable
ALTER TABLE "organizationSettings" ADD COLUMN "aiEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "organizationSettings" ADD COLUMN "aiCredentialSource" TEXT NOT NULL DEFAULT 'vendor';
ALTER TABLE "organizationSettings" ADD COLUMN "aiProvider" TEXT;
ALTER TABLE "organizationSettings" ADD COLUMN "aiKeyCiphertext" BYTEA;
ALTER TABLE "organizationSettings" ADD COLUMN "aiKeyFingerprint" TEXT;
ALTER TABLE "organizationSettings" ADD COLUMN "aiMonthlyBudgetUsd" DECIMAL(65,30);
ALTER TABLE "organizationSettings" ADD COLUMN "aiFeatureFlags" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "aiUsageEvent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT,
    "feature" TEXT NOT NULL,
    "promptTemplate" TEXT NOT NULL,
    "promptVersion" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costMicros" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "aiUsageEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "aiUsageEvent_organizationId_createdAt_idx" ON "aiUsageEvent"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "aiUsageEvent_organizationId_feature_createdAt_idx" ON "aiUsageEvent"("organizationId", "feature", "createdAt");

-- AddForeignKey
ALTER TABLE "aiUsageEvent" ADD CONSTRAINT "aiUsageEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "aiUsageEvent" ADD CONSTRAINT "aiUsageEvent_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "member"("id") ON DELETE SET NULL ON UPDATE CASCADE;
