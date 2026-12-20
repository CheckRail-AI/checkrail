-- Task 11: SkillPack review queue support
ALTER TABLE "reviewRequest" ADD COLUMN "artifactType" TEXT NOT NULL DEFAULT 'bundle';
ALTER TABLE "reviewRequest" ADD COLUMN "skillPackVersionId" TEXT;
ALTER TABLE "reviewRequest" ALTER COLUMN "bundleVersionId" DROP NOT NULL;

CREATE INDEX "reviewRequest_organizationId_artifactType_status_idx"
  ON "reviewRequest"("organizationId", "artifactType", "status");

CREATE INDEX "reviewRequest_skillPackVersionId_idx"
  ON "reviewRequest"("skillPackVersionId");

ALTER TABLE "reviewRequest"
  ADD CONSTRAINT "reviewRequest_skillPackVersionId_fkey"
  FOREIGN KEY ("skillPackVersionId") REFERENCES "skillPackVersion"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
