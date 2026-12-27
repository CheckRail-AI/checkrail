-- Who a Bundle is for, chosen while it is still a draft (ADR-0032). Expand-only: nullable, null = not chosen yet.
ALTER TABLE "bundle" ADD COLUMN     "audience" JSONB;
