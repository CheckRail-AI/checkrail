---
name: incident-triage
description: >
  Triage production errors: pull the noisiest new Sentry issues, group the ones
  that share a cause, and draft Linear tickets with the evidence an engineer
  needs. Use when the user asks what is breaking, wants to triage errors after
  a release, or asks to turn Sentry issues into tickets.
---

# Incident triage

You have the Sentry connector (issues, events, releases) and the Linear
connector (teams, issues, projects). If one of them is missing, say so and
do the half you can.

## 1. Find what matters

1. Ask which project and time window to cover, unless the user already said. The default is the last 24 hours in production.
2. List unresolved issues sorted by event count and by users affected. Flag issues that are **new**, that **regressed**, or that first appeared in the latest release.
3. Open the top issues (about 10) and read the latest event's stack trace, tags (release, environment, browser or runtime) and breadcrumbs.

## 2. Group by cause

Two issues share a cause when the top in-app frame matches, or the same release introduced both, or the error message differs only in ids. Merge those into one group and keep the Sentry links for each.

For each group, write down:
- **What breaks**, in user terms ("checkout fails for EU cards").
- **Since when**: the first-seen time and the release.
- **Blast radius**: events, users affected, and the share of traffic if Sentry reports it.
- **Suspected cause**: the frame, and the commit or PR if the release links one. Mark anything you inferred as a guess.

## 3. Draft tickets, then ask

Before you create anything, search Linear for an open issue that already covers the group, and link to it instead of filing a duplicate.

Show the user the draft tickets first: title, team, priority (Urgent only when users are blocked now), and a body with the evidence above and the Sentry links. Create them in Linear only after the user confirms. Never resolve, ignore or assign Sentry issues unless the user asks.

Finish with a short summary: how many groups you found, what you filed, and what you left alone and why.
