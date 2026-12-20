-- Connector review (#116): a ReviewRequest can be about a connector. Expand-only (#55).

-- AlterTable
ALTER TABLE "reviewRequest" ADD COLUMN     "mcpServerId" TEXT;

-- CreateIndex
CREATE INDEX "reviewRequest_mcpServerId_idx" ON "reviewRequest"("mcpServerId");

