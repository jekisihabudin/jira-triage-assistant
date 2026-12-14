# Jira Triage Assistant — Triage Rules

Deterministic, explainable triage for Jira issues. No LLM, no network, no
randomness: the same issue always produces the same priority, summary and
actions. The engine (`src/triage-engine.js`) is pure JavaScript with zero dependencies,
so it can run inside the Forge app and be unit-tested with plain Node.

## Input

`triageIssue(issue, now)` reads these Jira fields (all optional except the
text fields; missing fields fall back to safe defaults):

| Field | Used for |
|---|---|
| `type` | Base score: Incident (incl. JSM `[System] Incident`, Major/Production Incident) / Bug (incl. Defect) / Story (incl. User Story) / Task; unknown types score as Task |
| `priority` | Reporter's Jira priority (Highest … Lowest) |
| `summary`, `description` | Keyword signals (case-insensitive word-boundary match, common inflections allowed; URLs, bare-domain links (plausible TLD only, so "Payment.failed" prose keeps its signals) and email addresses are stripped first, so a pasted link slug cannot create signals) |
| `labels` | Signal labels, duplicate flag |
| `components` | Named in the summary |
| `status`, `statusCategory` | Done-category issues skip triage; In Progress category lowers the score (category key survives custom/localised status names) |
| `created` | Age of the issue (in days, against `now`) |
| `comments` | Discussion heat |
| `assignee` | Unassigned issues score higher |

## Scoring

| Signal | Points |
|---|---|
| Type: Incident | +40 |
| Type: Bug | +20 |
| Type: Story | +10 |
| Type: Task | +5 |
| Jira priority: Highest / High / Medium / Low / Lowest (custom names Critical/Blocker, Urgent/Major, Normal, Minor, Trivial map to the same bands; unknown names default to Medium) | +30 / +20 / +10 / 0 / −5 |
| Any critical keyword (`crash`, `outage`, `data loss`, `security`, `vulnerable`, `login` / `logged in` / `sign in` / `signed in`, `payment`, `down`, `breach`, …) | +25 (once) |
| Any major keyword (`error`, `fail`, `slow`, `timeout` / `times out`, `broken`, `regression`, …) | +10 (once) |
| Any minor keyword (`typo`, `cosmetic`, `docs`, `documentation`, `wording`, …) | −15 (once) |
| Critical label (`production`, `blocker`, `security`, `regression`, …) | +10 each, capped at +20 |
| Major label (`performance`, `ux`, `api`, …) | +5 each, capped at +10 |
| Open > 30 days | +5 |
| Open > 90 days | +10 |
| More than 10 comments | +10 |
| Zero comments and open > 14 days | +5 |
| Unassigned | +5 |
| Status in the In Progress category (name "In Progress" only when no category is known) | −5 |

Each keyword category is counted **once per issue**, no matter how many
matching words appear. A duplicate is never a P0 (capped at P1, with a
reason line explaining the cap). Labels are deduplicated before scoring (underscore spellings like `customer_facing` / `sev_1` match the hyphenated signal labels),
and a capped label contribution says so in its reason line.

## Priority bands

| Score | Priority | Meaning |
|---|---|---|
| ≥ 90 | **P0** | Drop everything and fix it now |
| 55–89 | **P1** | Fix in the current sprint |
| 25–54 | **P2** | Schedule in an upcoming sprint |
| < 25 | **P3** | Backlog — handle during grooming |

## Summary

One paragraph, generated from a template:

> "This {type} in {components} was open for {n} days. Detected signals:
> {keywords} (critical/major/cosmetic). It scores {score} points and is
> triaged as {priority} — {meaning}."

The summary also lists the exact score contributions in `reasons`, so the
panel can show users *why* an issue got its priority.

## Suggested actions

Actions are derived from the priority plus the issue's situation:

| Situation | Action added |
|---|---|
| P0 | Escalate to on-call immediately; post a status update for affected users |
| P1 | Add to the current sprint and assign an owner |
| P2 | Schedule in an upcoming sprint |
| P3 | Move to the backlog for grooming |
| Label `duplicate`, or text asserts a duplicate ("duplicate of …", "dup of CS-9", "same as CS-9", "this is a duplicate", "marked/closing as duplicate", "duplicated in CS-9") | Mark as duplicate and link the original issue (only action — no sprint/backlog/assign advice for a duplicate) |
| No assignee | Assign to the component owner |
| Bug/Incident with a description shorter than 80 chars | Ask the reporter for reproduction steps and expected behaviour |
| More than 10 comments | Review the latest comments for new context before acting |
| P3 and open > 90 days | Consider closing as stale if nothing has changed |
| Status in the Done category (or named Done / Resolved / Closed when no category is known) | Verify the fix and close the issue (no triage) |

## Worked examples

| Issue | Score | Priority | Why |
|---|---|---|---|
| PROJ-101 — production checkout outage, Highest, 12 comments | 140 | P0 | Incident + outage + production/blocker labels |
| PROJ-102 — login 500 after password reset, regression | 85 | P1 | Bug + login keyword + regression label |
| PROJ-103 — dark-mode story, Medium | 25 | P2 | Plain story, no urgency signals |
| PROJ-104 — typo in email, duplicate, 44 days, no comments | 20 | P3 | Cosmetic, duplicate, ignored |
| PROJ-105 — update API docs | 10 | P3 | Documentation task |
| PROJ-106 — Android crash on startup, Highest, 18 comments | 100 | P0 | Bug + crash keyword + production label |

## Tests

```bash
npm test   # unit tests: mapper, ADF, Confluence helpers, keyword matching
```

## Limitations

- Keyword matching is word-boundary-based and English-only (so "change"
  does not trigger "hang", "download" does not trigger "down", and UI
  phrases like "drop-down menu" / "scroll down" / "slows down" do
  not count as a service being down). Explicit negation next to a
  keyword is honoured, including bounded intervening words ("no
  outage", "without any outage", "no reported outage", "not
  experiencing an outage", "free from crashes", "not a crash",
  "isn't down", "not currently down", "never crashes",
  "crash-free", and compound events like "no payment failures" /
  "no security breach"), but negating a desired action
  still counts ("no payment possible", "cannot login"), as does a
  missing safeguard ("no error handling"); sarcasm and non-English
  text are not understood.
- The engine cannot detect a duplicate unless the issue is labelled
  `duplicate` or the text asserts one ("duplicate of …", "same as
  CS-9", "this is a duplicate", "marked/closing as duplicate").
  A bare "duplicate ticket" does not count ("duplicate tickets are
  being created" describes a defect, not this issue). "Same as yesterday" and negated or
  questioned or hedged mentions ("not a duplicate of …", "possible
  duplicate of CS-9", "check if this is a duplicate", "is this a
  duplicate of CS-9" / "could this be a duplicate of CS-9" without
  the "?", "verify duplicate of CS-9") do not count, and
  neither does an assertion pointing at this issue itself
  ("CS-10 is a duplicate of CS-9" written on CS-9); a
  negation in an earlier clause ("not urgent, duplicate of CS-9")
  does not cancel the assertion, and affirming idioms ("no doubt
  this is a duplicate of CS-9", "not only a duplicate of CS-9")
  still count as assertions.
- Scores are a triage *starting point*, not a decision: the panel is
  read-only and never changes the issue, so a human triager can always
  ignore or override the suggestion in Jira itself.
