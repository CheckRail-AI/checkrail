# Cloud gateway as default proxy mode

New organizations default to **cloud_gateway** proxy mode; **local_proxy** is opt-in. **local_proxy** was validated first, to settle the event schema before cloud gateway shipped (stdio tunnel complexity).

**Open (at the time):** Cloud gateway + stdio MCP may require a device-side tunnel in v1. **Resolved:** stdio servers are tunnelled to the device in cloud mode.
