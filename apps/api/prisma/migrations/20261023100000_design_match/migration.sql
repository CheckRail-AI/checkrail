-- Expand-only (#120 design match): a reason per tool policy rule, and the
-- provider lock-down steps an admin confirmed for a connector's OAuth app.
ALTER TABLE "toolPolicyRule" ADD COLUMN "reason" TEXT;
ALTER TABLE "upstreamOAuthApp" ADD COLUMN "lockdownConfirmed" TEXT[] DEFAULT ARRAY[]::TEXT[];
