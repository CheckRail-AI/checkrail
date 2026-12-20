-- Expand-only: one-way platform bootstrap state latch and draft contributor tracking for four-eyes review integrity.
BEGIN;

CREATE TABLE "platformBootstrapState" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "bootstrappedByUserId" TEXT NOT NULL,
    "bootstrappedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platformBootstrapState_pkey" PRIMARY KEY ("id")
);

INSERT INTO "platformBootstrapState" ("id", "bootstrappedByUserId", "bootstrappedAt")
SELECT 'singleton', "userId", "grantedAt"
FROM "platformOperator"
ORDER BY "grantedAt" ASC
LIMIT 1
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "bundleVersion" ADD COLUMN "contributorMemberIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "skillPackVersion" ADD COLUMN "createdByMemberId" TEXT;
ALTER TABLE "skillPackVersion" ADD COLUMN "contributorMemberIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "mcpServer" ADD COLUMN "contributorMemberIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

COMMIT;
