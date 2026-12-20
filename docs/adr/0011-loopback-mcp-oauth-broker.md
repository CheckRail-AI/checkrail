# Loopback MCP OAuth broker

Org-managed HTTP MCP servers may require OAuth. AI clients authenticate against a **split broker**:

1. **Authorization server (AS)** — HTTPS on the control plane (`apps/api`, `MCP_OAUTH_ISSUER`). Issues authorization codes, refresh tokens, and MCP access JWTs (ES256). Exposes RFC 8414 metadata, dynamic client registration for native loopback clients, and admin grant revocation (`/v1/mcp-client-grants`).
2. **Resource server (RS)** — HTTP on loopback on each enrolled device (`packages/desktop-engine`). Serves `http://127.0.0.1:{port}/mcp/{deviceId}/{clientTarget}/{serverId}` with OAuth protected-resource metadata pointing at the AS. Validates MCP bearer tokens separately from the device sync JWT.

**Token separation:** Device PKCE tokens (`DEVICE_JWT_SECRET`) gate sync, inventory, and grant-status polling only. MCP client tokens (`MCP_OAUTH_PRIVATE_KEY`) gate AI-client → loopback proxy traffic. Revoking an MCP grant does not offboard the device.

**Device egress:** Credentialed upstream HTTP MCP (Bearer from OAuth or `static_headers`) is fetched from the laptop, not the cloud gateway, so employee credentials and upstream allowlists stay on the device path.

**Considered:** Cloud gateway as MCP RS (rejected — couples client OAuth to vendor egress and complicates per-device resource URLs). Reusing device JWT for MCP clients (rejected — no per-client revocation, wrong audience).

**Amended 2026-10-17:** the gateway is now also an OAuth-protected resource for hosted Agent Clients, which have no device path ([ADR-0019](./0019-org-endpoint-for-hosted-agent-clients.md)). The loopback RS above remains the device path. "Device egress" no longer applies to `oauth` upstreams, whose tokens are brokered and injected by the gateway ([ADR-0020](./0020-upstream-credential-broker.md)). It still applies to device-only secrets.

**Amended 2026-12-12:** the engine-side RS in `packages/desktop-engine` was never wired to the CheckRail Agent (the supervisor never sent its `oauth` configuration) and has been removed. Enrolled devices reach org MCP through the Rust local proxy or the gateway; the AS above still serves the gateway's Org endpoint. Restore the RS from git history if the device path is built.
