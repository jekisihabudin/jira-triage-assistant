# Jira Triage Assistant — Codegeist 2026

Triage every Jira issue in seconds — a clear summary and a suggested
priority, right inside the issue, no AI bill attached.

Built for [Codegeist 2026](https://codegeist2026.devpost.com/) (Atlassian,
Devpost) — category **Apps for Software Teams**, targeting the **Best Rovo /
Assignable Agents** bonus. $120,000+ in prizes, 33 paid places. Submission
closes **23 Dec 2026 03:00 WIB**.

## What it does

The app adds a **Triage Assistant** panel to every Jira issue. Opening an
issue shows:

1. **A one-paragraph triage summary** — what the issue is, how long it has
   been open, which signals were detected, and the triage result.
2. **A suggested priority (P0–P3)** with its score — P0 means "drop
   everything", P3 means "backlog".
3. **The reasons behind the priority**, in plain language (e.g. "critical
   keywords: outage, payment (+25)").
4. **Linked Confluence pages** cited as background, when the issue links
   any.
5. **Suggested next steps** — escalate, sprint it, assign an owner, ask
   the reporter for reproduction steps, and so on.

## How it works (no paid LLM)

The triage is **fully deterministic**: fixed scoring rules over the issue's
type, Jira priority, keywords, labels, age, comment count, assignee and
status. The same issue always produces the same priority. There are no LLM
calls anywhere — no API keys, no per-call cost.

- Rules spec: `../triage-rules/RULES.md`
- Rule engine (single source of truth): `../triage-rules/triage.js`
- The Forge app ships a copy at `src/triage-engine.js` (Forge only deploys
  `src/`, so keep the two in sync when the rules change).

## Project layout

```
manifest.yml              Forge modules, resources, scopes
package.json
src/
  index.js                Resolver: `getTriage` (reads the issue, runs the engine)
  issue-map.js            Maps a Jira REST issue to engine input (pure, tested)
  triage-engine.js        Deterministic rule engine (deployable copy)
  adf.js                  Atlassian Document Format -> plain text
  confluence.js           Finds + resolves linked Confluence pages
  frontend/index.jsx      Issue panel UI (UI Kit, render: native)
test/
  triage.test.js          Unit tests for the app's own code (mapper, ADF, Confluence)
```

## Setup (needs an Atlassian account — see below)

```bash
npm install -g @forge/cli
forge login                 # with a Forge-scoped Atlassian API token
forge deploy
forge install --demo-site   # free demo site with seeded Jira data (90 days)
npm test                    # unit tests (no login needed)
```

## Rovo agent (planned)

The panel is step one. Step two wires the same `getTriage` resolver into a
`rovo:agent` module so the triage is also callable from Rovo Chat — that is
what the **Best Rovo / Assignable Agents** bonus rewards. See `../PLAN.md`.

## License

MIT
