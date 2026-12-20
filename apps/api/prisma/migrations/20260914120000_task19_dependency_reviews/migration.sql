-- AlterTable
ALTER TABLE "reviewRequest" ADD COLUMN "parentReviewRequestId" TEXT;

-- CreateIndex
CREATE INDEX "reviewRequest_parentReviewRequestId_idx" ON "reviewRequest"("parentReviewRequestId");

-- AddForeignKey
ALTER TABLE "reviewRequest" ADD CONSTRAINT "reviewRequest_parentReviewRequestId_fkey" FOREIGN KEY ("parentReviewRequestId") REFERENCES "reviewRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
