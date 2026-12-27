-- Skills over MCP (ADR-0032). Expand-only: a nullable column and a column with a default.
ALTER TABLE "skillPackVersion" ADD COLUMN     "skillManifest" JSONB;

ALTER TABLE "organizationSettings" ADD COLUMN     "skillsOverMcpEnabled" BOOLEAN NOT NULL DEFAULT false;
