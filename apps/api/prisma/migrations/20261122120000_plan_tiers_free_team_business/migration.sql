-- ADR-0028 cloud plans. Expand-only: new enum values, nothing renamed or removed.
ALTER TYPE "PlanTier" ADD VALUE IF NOT EXISTS 'free';
ALTER TYPE "PlanTier" ADD VALUE IF NOT EXISTS 'team';
ALTER TYPE "PlanTier" ADD VALUE IF NOT EXISTS 'business';
