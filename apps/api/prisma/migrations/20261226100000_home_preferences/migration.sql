-- Skippable Get started steps (per org) and hidden Home sections (per Member). Expand-only: a column with a default and a new table.
ALTER TABLE "organizationSettings" ADD COLUMN     "onboardingSkipped" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "memberHomePreference" (
    "memberId" TEXT NOT NULL,
    "hidden" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "memberHomePreference_pkey" PRIMARY KEY ("memberId")
);

-- AddForeignKey
ALTER TABLE "memberHomePreference" ADD CONSTRAINT "memberHomePreference_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

