-- #206 self-serve sign-up: an org's company domain. Expand-only: nullable columns and a
-- unique index on the verified domain (NULLs do not collide, so unverified claims coexist).
ALTER TABLE "organizationSettings" ADD COLUMN "domain" TEXT;
ALTER TABLE "organizationSettings" ADD COLUMN "domainToken" TEXT;
ALTER TABLE "organizationSettings" ADD COLUMN "verifiedDomain" TEXT;
CREATE UNIQUE INDEX "organizationSettings_verifiedDomain_key" ON "organizationSettings"("verifiedDomain");
