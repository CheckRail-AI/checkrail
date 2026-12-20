-- Auto-join by verified company domain (#228). Expand-only: a column with a default.
ALTER TABLE "organizationSettings" ADD COLUMN "autoJoin" BOOLEAN NOT NULL DEFAULT false;
