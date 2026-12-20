-- Token endpoint client auth method for upstream OAuth apps (ADR-0020): DCR asks for one the provider advertises.

-- AlterTable
ALTER TABLE "upstreamOAuthApp" ADD COLUMN "tokenEndpointAuthMethod" TEXT NOT NULL DEFAULT 'client_secret_basic';
