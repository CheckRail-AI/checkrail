-- Catalog archive: Bundle + SkillPack retired from active catalog without deleting history.
ALTER TABLE "bundle" ADD COLUMN "archivedAt" TIMESTAMP(3),
ADD COLUMN "archivedByMemberId" TEXT;

ALTER TABLE "skillPack" ADD COLUMN "archivedAt" TIMESTAMP(3),
ADD COLUMN "archivedByMemberId" TEXT;

CREATE INDEX "bundle_organizationId_archivedAt_idx" ON "bundle"("organizationId", "archivedAt");
CREATE INDEX "skillPack_organizationId_archivedAt_idx" ON "skillPack"("organizationId", "archivedAt");
