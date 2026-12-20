# Open source under AGPL-3.0; self-hosting is free

CheckRail's source is public. `apps/*`, `packages/desktop-engine`, `packages/credential-broker` and `packages/mcp-governance` are **AGPL-3.0-only**. The packages other tools reuse (`manifest-schema`, `inventory-schema`, `adapters-*`, mirrored into agent-census) are **MIT**. Copyright: JAyokunle Enterprise UG (haftungsbeschränkt). The hosted EU cloud is the paid product; its plans and prices are a separate decision.

**Self-hosted is free and complete.** A `self_hosted` API needs no license: it boots with `CHECKRAIL_ORG_SLUG`, serves that one Organization with every feature and no seat limit (`seatLimit` is set to `UNLIMITED_SEATS`), and never expires. Supersedes the self-hosted license of ADR-0009 and the license-expiry gate of ADR-0010 for these installs. The license code is gone: an install set up with a `CHECKRAIL_LICENSE` sets `CHECKRAIL_ORG_SLUG` to the slug the license carried and keeps its org.

**Self-hosters build their own desktop agent.** The prod agent compiles its API and gateway URLs in (`CHECKRAIL_PROD_API_URL`, `CHECKRAIL_PROD_GATEWAY_URL`), and our signed builds point at our cloud. A self-hosted customer builds and signs the agent with their own URLs and their own Apple and Windows certificates ([self-hosting — desktop agent](../self-hosting.md#build-your-own-desktop-agent)).

**Why AGPL:** it is OSI open source, so buyers and contributors accept it, and anyone offering a modified CheckRail as a network service must publish their changes, which keeps a competitor from taking the code into a closed hosted product. MIT for the schema and adapter packages lets other tools read and write CheckRail's formats without that obligation.

**Why the cloud is the only paid tier:** a license key in open source code is honour-ware, and keeping a separate paid feature set is not worth its cost. What buyers pay for is not running Postgres, the gateway and backups themselves, plus EU hosting.

**Trade-offs:** contributions under AGPL alone cannot be relicensed for an Enterprise contract, so outside contributions need a contributor agreement: [CLA.md](../../CLA.md), signed through CLA Assistant, licenses each contribution to us under any terms and promises it stays available under the license it was contributed under. The name "CheckRail" is protected by trademark, not by the code license ([TRADEMARK.md](../../TRADEMARK.md)). A company that only needs the Org endpoint for hosted AI tools can self-host without building the desktop agent.

**Considered:** MIT/Apache for everything (rejected — a competitor can host it closed). FSL/BUSL source-available (rejected — not open source, and some buyers reject it). Open core with a paid self-hosted key (rejected — see above).
