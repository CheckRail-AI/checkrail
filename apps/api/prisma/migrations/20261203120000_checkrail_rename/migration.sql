-- CheckRail rename (#251, ADR-0031): stored values move from "semantik" to "checkrail".
-- Data and one column default only; no column or table changes.

-- Credential key label: the env var is now CHECKRAIL_CREDENTIAL_KEK.
ALTER TABLE "orgDataKey" ALTER COLUMN "kekId" SET DEFAULT 'env:CHECKRAIL_CREDENTIAL_KEK';
UPDATE "orgDataKey" SET "kekId" = 'env:CHECKRAIL_CREDENTIAL_KEK' WHERE "kekId" = 'env:SEMANTIK_CREDENTIAL_KEK';

-- Manifests: the format name, the built-in MCP server id, and the seeded bundle and pack slugs.
UPDATE "bundleVersion"
SET manifest = replace(replace(replace(replace(manifest::text,
  '"apiVersion": "semantik/v1"', '"apiVersion": "checkrail/v1"'),
  '"id": "semantik"', '"id": "checkrail"'),
  '"skillPackId": "authoring-semantik-bundles"', '"skillPackId": "authoring-checkrail-bundles"'),
  '"name": "semantik-admins"', '"name": "checkrail-admins"')::jsonb
WHERE manifest::text LIKE '%semantik%';

-- The seeded admins bundle's own text.
UPDATE "bundleVersion"
SET manifest = replace(manifest::text, 'Semantik', 'CheckRail')::jsonb
WHERE manifest -> 'metadata' ->> 'name' = 'checkrail-admins';

UPDATE "bundle"
SET slug = 'checkrail-admins',
    "displayName" = replace("displayName", 'Semantik', 'CheckRail'),
    description = replace(description, 'Semantik', 'CheckRail')
WHERE slug = 'semantik-admins';

-- The seeded authoring pack. skillName stays: it is the name inside the stored SKILL.md.
UPDATE "skillPack"
SET slug = 'authoring-checkrail-bundles',
    "displayName" = 'Authoring CheckRail bundles',
    description = replace(replace(description, 'semantik/v1', 'checkrail/v1'), 'Semantik', 'CheckRail')
WHERE slug = 'authoring-semantik-bundles';

UPDATE "team" SET name = 'CheckRail Admins' WHERE name = 'Semantik Admins';
