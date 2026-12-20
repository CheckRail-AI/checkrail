-- Org-shared Connector auth (#148, ADR-0020, ADR-0022):
-- static_headers (encrypted request headers on McpServer) and client_credentials (org token cache on UpstreamOAuthApp).

-- AlterEnum
ALTER TYPE "McpServerAuthType" ADD VALUE IF NOT EXISTS 'static_headers';
ALTER TYPE "McpServerAuthType" ADD VALUE IF NOT EXISTS 'client_credentials';

-- AlterTable
ALTER TABLE "upstreamOAuthApp"
  ALTER COLUMN "authorizationEndpoint" SET DEFAULT '',
  ADD COLUMN "accessTokenCiphertext" BYTEA,
  ADD COLUMN "accessTokenExpiresAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "mcpServer"
  ADD COLUMN "headersCiphertext" BYTEA,
  ADD COLUMN "headerNames" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "headersSetAt" TIMESTAMP(3);
