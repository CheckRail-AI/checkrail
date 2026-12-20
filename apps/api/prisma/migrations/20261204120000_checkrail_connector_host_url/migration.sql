-- CheckRail rename follow-up (#251, ADR-0031): hosted connectors store their full URL,
-- CONNECTOR_HOST_URL included, and 20261203120000_checkrail_rename left them on
-- connectors.semantik.tech. That host now answers 308, the gateway does not follow
-- redirects, and every Org endpoint request waited out the upstream timeout.
-- Same server on its new host, so this is not the url change ADR-0022 §4 sends to review.
-- Data only.
UPDATE "mcpServer"
SET url = replace(url, 'https://connectors.semantik.tech/', 'https://connectors.checkrail.ai/')
WHERE url LIKE 'https://connectors.semantik.tech/%';

UPDATE "bundleVersion"
SET manifest = replace(manifest::text,
  '"https://connectors.semantik.tech/', '"https://connectors.checkrail.ai/')::jsonb
WHERE manifest::text LIKE '%"https://connectors.semantik.tech/%';
