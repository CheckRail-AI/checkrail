-- Credential broker (#97, ADR-0020). Expand-only (#55): new tables only.

-- CreateTable
CREATE TABLE "upstreamOAuthApp" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mcpServerId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "authorizationEndpoint" TEXT NOT NULL,
    "tokenEndpoint" TEXT NOT NULL,
    "revocationEndpoint" TEXT,
    "clientId" TEXT NOT NULL,
    "clientSecretCiphertext" BYTEA,
    "source" TEXT NOT NULL DEFAULT 'admin',
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "upstreamOAuthApp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "linkedAccount" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "refreshTokenCiphertext" BYTEA,
    "accessTokenCiphertext" BYTEA,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "grantedScopes" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "linkedAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orgDataKey" (
    "organizationId" TEXT NOT NULL,
    "wrappedKey" BYTEA NOT NULL,
    "kekId" TEXT NOT NULL DEFAULT 'env:SEMANTIK_CREDENTIAL_KEK',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "orgDataKey_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "upstreamLinkState" (
    "id" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "codeVerifierCiphertext" BYTEA NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "upstreamLinkState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "upstreamOAuthApp_organizationId_mcpServerId_key" ON "upstreamOAuthApp"("organizationId", "mcpServerId");

-- CreateIndex
CREATE INDEX "linkedAccount_organizationId_appId_idx" ON "linkedAccount"("organizationId", "appId");

-- CreateIndex
CREATE UNIQUE INDEX "linkedAccount_memberId_appId_key" ON "linkedAccount"("memberId", "appId");

-- CreateIndex
CREATE UNIQUE INDEX "upstreamLinkState_stateHash_key" ON "upstreamLinkState"("stateHash");

-- CreateIndex
CREATE INDEX "upstreamLinkState_expiresAt_idx" ON "upstreamLinkState"("expiresAt");

-- AddForeignKey
ALTER TABLE "linkedAccount" ADD CONSTRAINT "linkedAccount_appId_fkey" FOREIGN KEY ("appId") REFERENCES "upstreamOAuthApp"("id") ON DELETE CASCADE ON UPDATE CASCADE;

