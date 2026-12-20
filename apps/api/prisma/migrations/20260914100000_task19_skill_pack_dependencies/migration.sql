-- AlterTable
ALTER TABLE "skillPackVersion" ADD COLUMN "skillName" TEXT,
ADD COLUMN "dependencies" JSONB NOT NULL DEFAULT '[]';
