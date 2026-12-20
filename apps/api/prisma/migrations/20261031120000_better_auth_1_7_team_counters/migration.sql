-- Better Auth 1.7 organization plugin: team seat counter and team membership key.
-- Both are written only by Better Auth; existing rows keep memberCount 0 and a null membershipKey.

-- AlterTable
ALTER TABLE "team" ADD COLUMN     "memberCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "teamMember" ADD COLUMN     "membershipKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "teamMember_membershipKey_key" ON "teamMember"("membershipKey");

