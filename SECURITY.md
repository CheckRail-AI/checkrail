# Security Policy

CheckRail is built to govern AI tooling and credentials across organizations. We take vulnerability reports seriously and appreciate responsible disclosure.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report security issues through either channel:

1. **GitHub Private Vulnerability Reporting (preferred):** use the **Report a vulnerability** button in this repository's **Security** tab.
2. **Email:** [security@checkrail.ai](mailto:security@checkrail.ai)

Please include:
- A description of the vulnerability and the affected component (`apps/api`, `apps/gateway`, `apps/connector-host`, `apps/admin`, `apps/desktop`, or `packages/*`).
- Steps to reproduce or a minimal proof of concept.
- Potential impact and any suggested remediation.

## Response Targets

| Milestone | Target |
|-----------|--------|
| Initial acknowledgement | Within 2 business days |
| Triage and severity assessment | Within 5 business days |
| Remediation plan / patch timeline | Shared once confirmed; critical issues prioritized immediately |

We will keep you updated through remediation and coordinate public disclosure once a fix is available.

## Supported Versions

Security fixes are applied to the latest minor release on `main`. Self-hosted operators should track tagged releases and watch the repository's **Security Advisories** and `CHANGELOG.md` for upgrade notes.

## Scope

In scope:
- CheckRail control plane (`apps/api`), admin console (`apps/admin`), MCP gateway (`apps/gateway`), hosted connector host (`apps/connector-host`), desktop agent (`apps/desktop`), desktop engine (`packages/desktop-engine`), credential broker (`packages/credential-broker`), MCP governance (`packages/mcp-governance`), and manifest/inventory/adapter packages.
- CheckRail Cloud (`*.checkrail.ai`) when testing against your own organization only — never access or modify other tenants' data.

Out of scope:
- Denial-of-service or volumetric load testing against CheckRail Cloud.
- Social engineering, phishing, or physical attacks against employees or infrastructure providers.
- Vulnerabilities in third-party upstream MCP servers not operated by CheckRail (report those to the upstream vendor; tell us if CheckRail's proxy or SSRF guard can better contain the blast radius).

## Security Documentation

- [Security Overview](./docs/security-overview.md) — data boundaries, encryption, telemetry scope, and cloud vs. self-hosted architecture.
- [Threat Model](./docs/threat-model.md) — desktop agent, credential broker vault, gateway chokepoints, and known open risks.
- [Self-Hosting Security Checklist](./docs/self-hosting.md#security-checklist) — hardening steps for VPC installs.
