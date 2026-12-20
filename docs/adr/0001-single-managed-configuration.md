# Single managed configuration on employee devices

Employee laptops run **one org-managed AI configuration** — no Personal profile and no Work/Personal toggle. The desktop agent always applies approved bundles and SkillPacks, routes MCP through the org proxy, and reports inventory and usage for that device.

**Supersedes:** the earlier Work/Personal split (rejected after scope review — corporate laptop implies full managed mode).

**Considered:** Work + Personal profiles (rejected — unnecessary on employer-managed machines). Optional employee-owned config namespace (rejected — same complexity as Personal).

**Amended 2026-10-17 ([ADR-0019](./0019-org-endpoint-for-hosted-agent-clients.md)):** this governs every enrolled **Device**. A Device is no longer required to use Semantik. Members whose AI tools are hosted (claude.ai, ChatGPT) reach remote MCP servers through the gateway's Org endpoint with no Device. The Semantik Agent is the full tier, not a prerequisite.
