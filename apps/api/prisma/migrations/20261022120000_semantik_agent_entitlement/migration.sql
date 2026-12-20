-- Semantik Agent entitlement (#120). Expand-only (#55): existing orgs default
-- to licensed, so no admin page disappears on deploy.

-- AlterTable
ALTER TABLE "organizationCommercial" ADD COLUMN "semantikAgent" BOOLEAN NOT NULL DEFAULT true;
