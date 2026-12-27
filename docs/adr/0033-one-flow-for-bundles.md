# One flow for a Bundle: what's in it, who gets it, live

Getting a Bundle to a Team took five screens: create an empty Bundle, write its YAML, review it, publish it, assign it. Nothing carried the Team from the first to the last, and publishing and assigning were separate actions, so a Bundle could be published and reach nobody, or a new version could be published while everyone kept the old one. Neither looked wrong anywhere.

## Decision

**The audience is chosen while the Bundle is put together**, and stored on the Bundle (`bundle.audience`: all Members, or a list of Teams). Until the Bundle is live it is a plan. The reviewer sees it, the risk report counts the Members and Devices it reaches, and going live starts from it. An editor sets it; it changes nothing on a Device.

**Going live is publishing and assigning in one action** (`POST /v1/bundle-versions/:id/go-live`, admin only). The body names the whole audience, and afterwards exactly those people have exactly that version: the Bundle's other SyncAssignments are replaced, and each target keeps its priority. The same call puts a first version live, replaces the current one, goes back to an older one, and changes who has it. The audience is checked before anything is published, and the call can be repeated: if it stops after publishing, sending it again finishes the job.

**Taking a Bundle offline** (`POST /v1/bundles/:id/take-offline`, admin only) removes its SyncAssignments and keeps who had it as the plan, so it can be put back.

**One composer** replaces the create form, the YAML page and the assign form: What's in it → Who gets it → Check & send. Skills and connectors come from the organization or straight from the Marketplace. YAML remains as an advanced view. The Bundle's page always shows the one step it is waiting for, and who takes it.

## What does not change

- Review by a second person, and one review covering the Bundle and its new SkillPacks ([ADR-0014](./0014-remote-mcp-server-and-agent-write-boundary.md)). An admin who reviews can approve and go live with one button, which is still two recorded decisions.
- Only an admin publishes or assigns. Neither endpoint may become an MCP tool.
- SyncAssignments stay what Devices are served from. `POST /v1/bundle-versions/:id/publish` and `/v1/sync-assignments` stay for scripts, and priorities are still set under Bundles → Who gets which bundle.

## Consequences

- A Bundle has one live version. Giving two Teams different versions of the same Bundle, which the old assign form allowed, now takes two Bundles; assignments that already do so keep working until the Bundle next goes live.
- `bundle.audience` is only read while nobody has the Bundle. Once it is live, the SyncAssignments say who has it.
