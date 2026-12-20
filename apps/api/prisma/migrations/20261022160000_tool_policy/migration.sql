-- Tool policy (ADR-0021, #99): allow/deny rules per server, tool selector and subject. Expand-only (#55).

-- CreateEnum
CREATE TYPE "ToolPolicySelector" AS ENUM ('name', 'readOnly', 'destructive', 'any');

-- CreateEnum
CREATE TYPE "ToolPolicySubject" AS ENUM ('all_members', 'team', 'agent_client');

-- CreateEnum
CREATE TYPE "ToolPolicyEffect" AS ENUM ('allow', 'deny');

-- CreateTable
CREATE TABLE "toolPolicyRule" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mcpServerId" TEXT NOT NULL,
    "selectorKind" "ToolPolicySelector" NOT NULL,
    "toolName" TEXT NOT NULL DEFAULT '',
    "subjectKind" "ToolPolicySubject" NOT NULL,
    "subjectId" TEXT NOT NULL DEFAULT '',
    "effect" "ToolPolicyEffect" NOT NULL,
    "createdByMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "toolPolicyRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "toolPolicyRule_organizationId_mcpServerId_idx" ON "toolPolicyRule"("organizationId", "mcpServerId");

-- CreateIndex
CREATE UNIQUE INDEX "toolPolicyRule_organizationId_mcpServerId_selectorKind_tool_key" ON "toolPolicyRule"("organizationId", "mcpServerId", "selectorKind", "toolName", "subjectKind", "subjectId");

