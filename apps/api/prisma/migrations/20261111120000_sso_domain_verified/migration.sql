-- SSO domain verification (#139): a provider takes sign-ins only once its domain's
-- DNS TXT record has been checked. Expand-only: nullable, the running release ignores it.
ALTER TABLE "ssoProvider" ADD COLUMN     "domainVerified" BOOLEAN;

-- Providers registered before this keep working (no lockout on deploy). They were
-- claimed first come, first served: an operator should review them once
-- (SELECT "providerId", "domain", "organizationId" FROM "ssoProvider").
UPDATE "ssoProvider" SET "domainVerified" = true;
