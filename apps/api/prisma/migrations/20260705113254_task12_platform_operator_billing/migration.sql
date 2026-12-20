-- CreateEnum
CREATE TYPE "OrgCommercialStatus" AS ENUM ('trial', 'active', 'grace', 'suspended', 'churned');

-- CreateEnum
CREATE TYPE "DeploymentMode" AS ENUM ('cloud', 'self_hosted');

-- CreateEnum
CREATE TYPE "PlanTier" AS ENUM ('trial', 'starter', 'pro', 'enterprise');

-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('member', 'operator');

-- AlterTable
ALTER TABLE "auditLog" ADD COLUMN     "actorType" "AuditActorType" NOT NULL DEFAULT 'member',
ADD COLUMN     "actorUserId" TEXT;

-- CreateTable
CREATE TABLE "organizationCommercial" (
    "organizationId" TEXT NOT NULL,
    "status" "OrgCommercialStatus" NOT NULL DEFAULT 'trial',
    "deploymentMode" "DeploymentMode" NOT NULL DEFAULT 'cloud',
    "planTier" "PlanTier" NOT NULL DEFAULT 'trial',
    "seatLimit" INTEGER NOT NULL DEFAULT 10,
    "trialEndsAt" TIMESTAMP(3),
    "graceEndsAt" TIMESTAMP(3),
    "stripeCustomerId" TEXT,
    "stripeSubscriptionId" TEXT,
    "licenseExpiresAt" TIMESTAMP(3),
    "selfHostedInstallId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organizationCommercial_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "platformOperator" (
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platformOperator_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "licenseHeartbeat" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "installId" TEXT NOT NULL,
    "activeSeats" INTEGER NOT NULL,
    "activeDevices" INTEGER NOT NULL,
    "agentVersion" TEXT,
    "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "licenseHeartbeat_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organizationCommercial_stripeCustomerId_key" ON "organizationCommercial"("stripeCustomerId");

-- CreateIndex
CREATE UNIQUE INDEX "organizationCommercial_stripeSubscriptionId_key" ON "organizationCommercial"("stripeSubscriptionId");

-- CreateIndex
CREATE UNIQUE INDEX "organizationCommercial_selfHostedInstallId_key" ON "organizationCommercial"("selfHostedInstallId");

-- CreateIndex
CREATE INDEX "licenseHeartbeat_organizationId_reportedAt_idx" ON "licenseHeartbeat"("organizationId", "reportedAt");

-- AddForeignKey
ALTER TABLE "platformOperator" ADD CONSTRAINT "platformOperator_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
