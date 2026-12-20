-- Add organization-configurable offline validation ceiling (0 = fail closed).
ALTER TABLE "organizationSettings"
ADD COLUMN "mcpOfflineGraceHours" INTEGER NOT NULL DEFAULT 24;

CREATE TABLE "mcpOAuthClient" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientName" TEXT,
    "applicationType" TEXT NOT NULL DEFAULT 'native',
    "tokenEndpointAuthMethod" TEXT NOT NULL DEFAULT 'none',
    "redirectUris" JSONB NOT NULL,
    "dynamicallyRegistered" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "mcpOAuthClient_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "mcpClientGrant" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "oauthClientId" TEXT NOT NULL,
    "clientTarget" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'mcp',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "mcpClientGrant_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "mcpAuthorizationCode" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientTarget" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'mcp',
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "codeChallengeMethod" TEXT NOT NULL DEFAULT 'S256',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "mcpAuthorizationCode_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "mcpRefreshToken" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "parentId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "mcpRefreshToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mcpOAuthClient_clientId_key" ON "mcpOAuthClient"("clientId");
CREATE INDEX "mcpOAuthClient_dynamicallyRegistered_idx" ON "mcpOAuthClient"("dynamicallyRegistered");
CREATE INDEX "mcpClientGrant_organizationId_revokedAt_idx" ON "mcpClientGrant"("organizationId", "revokedAt");
CREATE INDEX "mcpClientGrant_memberId_revokedAt_idx" ON "mcpClientGrant"("memberId", "revokedAt");
CREATE INDEX "mcpClientGrant_deviceId_revokedAt_idx" ON "mcpClientGrant"("deviceId", "revokedAt");
CREATE INDEX "mcpClientGrant_expiresAt_idx" ON "mcpClientGrant"("expiresAt");
CREATE UNIQUE INDEX "mcpClientGrant_deviceId_clientTarget_oauthClientId_resource_key" ON "mcpClientGrant"("deviceId", "clientTarget", "oauthClientId", "resource");
CREATE UNIQUE INDEX "mcpAuthorizationCode_codeHash_key" ON "mcpAuthorizationCode"("codeHash");
CREATE INDEX "mcpAuthorizationCode_grantId_idx" ON "mcpAuthorizationCode"("grantId");
CREATE INDEX "mcpAuthorizationCode_organizationId_expiresAt_idx" ON "mcpAuthorizationCode"("organizationId", "expiresAt");
CREATE INDEX "mcpAuthorizationCode_memberId_idx" ON "mcpAuthorizationCode"("memberId");
CREATE INDEX "mcpAuthorizationCode_deviceId_idx" ON "mcpAuthorizationCode"("deviceId");
CREATE INDEX "mcpAuthorizationCode_clientId_idx" ON "mcpAuthorizationCode"("clientId");
CREATE UNIQUE INDEX "mcpRefreshToken_tokenHash_key" ON "mcpRefreshToken"("tokenHash");
CREATE INDEX "mcpRefreshToken_grantId_revokedAt_idx" ON "mcpRefreshToken"("grantId", "revokedAt");
CREATE INDEX "mcpRefreshToken_familyId_revokedAt_idx" ON "mcpRefreshToken"("familyId", "revokedAt");
CREATE INDEX "mcpRefreshToken_parentId_idx" ON "mcpRefreshToken"("parentId");
CREATE INDEX "mcpRefreshToken_expiresAt_idx" ON "mcpRefreshToken"("expiresAt");

ALTER TABLE "organizationSettings"
ADD CONSTRAINT "organizationSettings_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mcpClientGrant"
ADD CONSTRAINT "mcpClientGrant_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpClientGrant"
ADD CONSTRAINT "mcpClientGrant_memberId_fkey"
FOREIGN KEY ("memberId") REFERENCES "member"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpClientGrant"
ADD CONSTRAINT "mcpClientGrant_deviceId_fkey"
FOREIGN KEY ("deviceId") REFERENCES "device"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpClientGrant"
ADD CONSTRAINT "mcpClientGrant_oauthClientId_fkey"
FOREIGN KEY ("oauthClientId") REFERENCES "mcpOAuthClient"("clientId")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mcpAuthorizationCode"
ADD CONSTRAINT "mcpAuthorizationCode_grantId_fkey"
FOREIGN KEY ("grantId") REFERENCES "mcpClientGrant"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpAuthorizationCode"
ADD CONSTRAINT "mcpAuthorizationCode_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpAuthorizationCode"
ADD CONSTRAINT "mcpAuthorizationCode_memberId_fkey"
FOREIGN KEY ("memberId") REFERENCES "member"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpAuthorizationCode"
ADD CONSTRAINT "mcpAuthorizationCode_deviceId_fkey"
FOREIGN KEY ("deviceId") REFERENCES "device"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpAuthorizationCode"
ADD CONSTRAINT "mcpAuthorizationCode_clientId_fkey"
FOREIGN KEY ("clientId") REFERENCES "mcpOAuthClient"("clientId")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mcpRefreshToken"
ADD CONSTRAINT "mcpRefreshToken_grantId_fkey"
FOREIGN KEY ("grantId") REFERENCES "mcpClientGrant"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcpRefreshToken"
ADD CONSTRAINT "mcpRefreshToken_parentId_fkey"
FOREIGN KEY ("parentId") REFERENCES "mcpRefreshToken"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
