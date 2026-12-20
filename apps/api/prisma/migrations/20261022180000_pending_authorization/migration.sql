-- Link now from MCP consent (#118): a held authorize request and the link state that resumes it. Expand-only (#55).

-- AlterTable
ALTER TABLE "upstreamLinkState" ADD COLUMN     "pendingAuthorizationId" TEXT;

-- CreateTable
CREATE TABLE "pendingAuthorization" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pendingAuthorization_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pendingAuthorization_expiresAt_idx" ON "pendingAuthorization"("expiresAt");

