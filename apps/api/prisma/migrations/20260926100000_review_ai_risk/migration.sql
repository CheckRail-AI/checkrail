-- Advisory TypeSafe risk signals per SkillPack review (ADR-0013 amendment)
ALTER TABLE "reviewRequest" ADD COLUMN "aiRisk" JSONB;
