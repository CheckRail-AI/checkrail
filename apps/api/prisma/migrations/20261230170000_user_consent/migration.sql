-- CreateTable
CREATE TABLE "userConsent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "version" TEXT NOT NULL,
    "organizationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "userConsent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "userConsent_userId_kind_createdAt_idx" ON "userConsent"("userId", "kind", "createdAt");

-- AddForeignKey
ALTER TABLE "userConsent" ADD CONSTRAINT "userConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

