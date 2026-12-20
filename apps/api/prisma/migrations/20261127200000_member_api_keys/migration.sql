-- AlterTable
ALTER TABLE "invocationEvent" ADD COLUMN     "apiKeyId" TEXT;

-- AlterTable
ALTER TABLE "organizationSettings" ADD COLUMN     "memberApiKeyMaxDays" INTEGER DEFAULT 90,
ADD COLUMN     "memberApiKeysEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "memberApiKey" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedByMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memberApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "memberApiKey_keyHash_key" ON "memberApiKey"("keyHash");

-- CreateIndex
CREATE INDEX "memberApiKey_organizationId_revokedAt_idx" ON "memberApiKey"("organizationId", "revokedAt");

-- CreateIndex
CREATE INDEX "memberApiKey_memberId_revokedAt_idx" ON "memberApiKey"("memberId", "revokedAt");

-- AddForeignKey
ALTER TABLE "memberApiKey" ADD CONSTRAINT "memberApiKey_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "member"("id") ON DELETE CASCADE ON UPDATE CASCADE;
