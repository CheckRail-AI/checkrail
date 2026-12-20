---
name: weekly-status
description: >
  Write a team's weekly status update from what actually happened in Linear
  and Slack: shipped, in progress, blocked, and next. Use when the user asks
  for a weekly update, a status report, a sprint summary, or "what did we do
  this week".
---

# Weekly status update

You have the Linear connector (issues, projects, cycles) and the Slack
connector (search, channels, threads). Write from evidence, not memory.

## 1. Scope

Confirm the team (or project) and the week, unless the user already said. The default is the last 7 days ending today. Ask which Slack channels count if the team's channel isn't obvious from its name.

## 2. Collect

- **Shipped:** Linear issues in that team moved to a completed state during the week. Group them by project.
- **In progress:** issues currently in progress, with their assignee and how long they've been in that state. Anything open for more than a week is a candidate risk.
- **Blocked:** issues labelled or marked blocked, and issues whose latest comment asks a question nobody answered.
- **Decisions and risks:** search the team's Slack channels for the week's threads with "decided", "decision", "blocked", "risk", "slip", "incident" or "postpone". Read each thread before you quote it.
- **Next:** the next cycle's or milestone's top issues.

## 3. Write

Keep it short enough to read in a minute:

```
## <Team> — week of <date>
**Shipped**
- <outcome in user terms> (<issue link>)
**In progress**
- <item> — <owner>, <state>
**Blocked / risks**
- <item> — <what unblocks it, who>
**Decisions**
- <decision> (<Slack thread link>)
**Next week**
- <item>
```

Rules:
- Name outcomes ("customers can export CSV"), not tickets ("ENG-412 done").
- Every line links to its source issue or thread.
- Don't invent dates, numbers or reasons. If you don't know something, leave it out or say it's unknown.
- Leave out private DMs and anything from channels the user didn't name.

Show the draft to the user. Post it to Slack only if they ask, and only to the channel they choose.
