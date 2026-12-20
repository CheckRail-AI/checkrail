BEGIN;

-- Multiple company domains per organization. Expand-only: existing columns on
-- organizationSettings stay intact for rolling deploys and rollback safety.
CREATE TABLE "organizationDomain" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "verifiedDomain" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organizationDomain_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "organizationDomain_verifiedDomain_key" ON "organizationDomain"("verifiedDomain");
CREATE UNIQUE INDEX "organizationDomain_organizationId_domain_key" ON "organizationDomain"("organizationId", "domain");
CREATE INDEX "organizationDomain_organizationId_idx" ON "organizationDomain"("organizationId");

ALTER TABLE "organizationDomain" ADD CONSTRAINT "organizationDomain_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill existing single-domain claims and verifications from organizationSettings.
INSERT INTO "organizationDomain" ("id", "organizationId", "domain", "token", "verifiedDomain", "verifiedAt", "createdAt")
SELECT
    'dom_' || md5(s."organizationId" || ':' || COALESCE(s."verifiedDomain", s."domain")),
    s."organizationId",
    COALESCE(s."verifiedDomain", s."domain"),
    COALESCE(s."domainToken", md5(random()::text || clock_timestamp()::text || s."organizationId")),
    s."verifiedDomain",
    CASE WHEN s."verifiedDomain" IS NOT NULL THEN s."updatedAt" ELSE NULL END,
    COALESCE(o."createdAt", s."createdAt", CURRENT_TIMESTAMP)
FROM "organizationSettings" s
JOIN "organization" o ON o."id" = s."organizationId"
WHERE COALESCE(s."verifiedDomain", s."domain") IS NOT NULL
ON CONFLICT DO NOTHING;

COMMIT;
