-- CheckRail rename follow-up (#251, ADR-0031): the seeded CheckRail Admins bundle
-- fixes the CheckRail MCP Server URL at seed time, and 20261203120000_checkrail_rename
-- left it on api.semantik.tech. Clients configured from it were then refused, because
-- the server now names itself https://api.checkrail.ai/v1/mcp. Data only. Matching the
-- quoted string alone keeps it exact without depending on jsonb's key formatting.
UPDATE "bundleVersion"
SET manifest = replace(manifest::text,
  '"https://api.semantik.tech/v1/mcp"', '"https://api.checkrail.ai/v1/mcp"')::jsonb
WHERE manifest::text LIKE '%"https://api.semantik.tech/v1/mcp"%';
