/**
 * What each sidebar page asks for first, so it can be requested before the page renders: next to
 * /v1/me on a full load, and when a sidebar link is pointed at. Only a head start: a page left out,
 * or a path that no longer matches, just loads as it would without this. test/page-data.test.ts checks them.
 */
export const PAGE_DATA: Record<string, readonly string[]> = {
  '/': ['/v1/home', '/v1/agent-client-allowlist/requests', '/v1/teams'],
  '/marketplace': ['/v1/marketplace', '/v1/connectors'],
  '/connectors': ['/v1/connectors', '/v1/tool-policy/subjects', '/v1/marketplace'],
  '/ai-tools': ['/v1/agent-client-allowlist', '/v1/mcp-client-grants', '/v1/org-endpoint', '/v1/agent-client-allowlist/requests', '/v1/teams'],
  '/policies': ['/v1/tool-policy/rules', '/v1/tool-policy/subjects', '/v1/connectors'],
  '/activity': ['/v1/analytics/activity/views?preset=1d', '/v1/analytics/activity?preset=1d&limit=100'],
  '/review': ['/v1/review-requests'],
  '/people/members': ['/v1/members'],
  '/devices': ['/v1/devices'],
  '/bundles': ['/v1/bundles'],
  '/skill-packs': ['/v1/skill-packs'],
}
