---
name: pr-review
description: >
  Review a GitHub pull request the way a careful teammate would: read the
  linked issue, the diff and the CI results, then leave findings ranked by
  severity. Use when the user asks to review a PR, check a PR before merging,
  or says "look at #123" or pastes a pull request link.
---

# Reviewing a pull request

You have the GitHub connector. Its tools read repositories, pull requests,
issues and checks. Use them; don't ask the user to paste the diff.

## 1. Gather context before judging

1. Fetch the pull request: title, body, base and head branches, author, and the files changed.
2. Open every issue the body references (`Closes #n`, `Refs #n`). The issue is the spec, so compare the PR against it.
3. Read the full diff. For any file where the hunk alone doesn't explain the change, also read the surrounding code at the head commit.
4. Fetch the check runs. If one failed, read its log before you say anything about correctness.
5. Look for the repository's own rules in `CONTRIBUTING.md`, `AGENTS.md`, `CLAUDE.md` and any PR template, and review against them.

## 2. Review

Look for, in this order:

- **Correctness:** wrong logic, missed edge cases (empty input, null, concurrency, time zones, retries), broken error handling, or a behaviour change the description doesn't mention.
- **Security:** user input reaching queries, shells, file paths or HTML; secrets in code or logs; authorization checks that were dropped or weakened.
- **Data safety:** migrations that drop or rename columns while old code still runs; writes that can't be undone.
- **Tests:** does a test fail if this logic breaks? Name the missing case.
- **Scope:** changes the issue didn't ask for.

Skip style nits a formatter or linter would catch.

## 3. Report

Rank findings most severe first. For each one, give:

- `path:line`
- what is wrong, in one sentence
- a concrete failure: the inputs or the state that make it break
- the smallest fix

End with one line: **ready to merge**, **merge after fixes**, or **needs rework**.

Post the review to GitHub only if the user asks. When you do, post line comments on the exact lines and a summary review comment, and never approve or merge on the user's behalf.
