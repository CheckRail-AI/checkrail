// Untyped vendor entry points (plain JS, no .d.ts shipped).
declare module '@brave/brave-search-mcp-server/dist/server.js' {
  const createMcpServer: () => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer
  export default createMcpServer
}
declare module '@activecampaign/postmark-mcp/index.js' {
  /** Exported by our load-time patch (src/patches.ts). */
  export function registerTools(server: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer): void
}
