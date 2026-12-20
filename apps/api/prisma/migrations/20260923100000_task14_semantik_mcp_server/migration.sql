-- CreateEnum
CREATE TYPE "McpResourceKind" AS ENUM ('device_loopback', 'control_plane');

-- AlterEnum
ALTER TYPE "AuditActorType" ADD VALUE 'agent';
ALTER TYPE "AuditActorType" ADD VALUE 'system';

-- AlterTable
ALTER TABLE "mcpClientGrant" ADD COLUMN     "kind" "McpResourceKind" NOT NULL DEFAULT 'device_loopback',
ALTER COLUMN "deviceId" DROP NOT NULL,
ALTER COLUMN "clientTarget" DROP NOT NULL;

-- AlterTable
ALTER TABLE "mcpAuthorizationCode" ALTER COLUMN "deviceId" DROP NOT NULL,
ALTER COLUMN "clientTarget" DROP NOT NULL;

-- AlterTable
ALTER TABLE "invocationEvent" ALTER COLUMN "deviceId" DROP NOT NULL,
ALTER COLUMN "proxyMode" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "mcpClientGrant_memberId_oauthClientId_resource_key" ON "mcpClientGrant"("memberId", "oauthClientId", "resource");

-- AlterTable
ALTER TABLE "mcpRefreshToken" ADD COLUMN     "scope" TEXT;
