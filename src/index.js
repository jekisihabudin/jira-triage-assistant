// Jira Triage Assistant — Forge function (resolver).
//
// One resolver, one job: `getTriage` reads the current Jira issue (+ any
// Confluence pages linked from it) and returns a deterministic triage:
// a one-paragraph summary, a suggested priority (P0–P3) with reasons, and
// suggested next steps. No LLM calls, no paid services.
//
// The scoring rules live in ONE place: src/triage-engine.js, whose source
// of truth is ../triage-rules/triage.js (spec: ../triage-rules/RULES.md,
// tests: ../triage-rules/test.js, 6/6 passing). The resolver only maps the
// Jira response into the engine's input shape (src/issue-map.js).
//
// Calls use api.asApp(), not asUser(): asUser() needs a per-user
// "Allow access" consent grant, and because the frontend catches the
// invoke error, that consent prompt never appears — the panel just
// showed "Triage unavailable". Read-only triage works fine as the app.
//
// Scopes needed (manifest.yml):
//   read:jira-work, read:confluence-content.summary

import ResolverModule from '@forge/resolver';
import apiModule, { route } from '@forge/api';
import { triageIssue } from './triage-engine.js';
import { mapJiraIssueToEngineInput } from './issue-map.js';
import { adfToText } from './adf.js';
import { extractConfluenceUrls, resolveLinkedPages } from './confluence.js';

// Interop guard: package.json has "type": "module", so webpack treats
// this file as strict ESM and a default import of the CommonJS
// @forge/resolver / @forge/api packages yields the module namespace
// object, not the class/API — `new Resolver()` then throws
// "out_namespaceObject is not a constructor" at invoke time
// (reproduced locally with a webpack bundle). Unwrap .default when
// present; fall back to the module itself otherwise.
const Resolver = ResolverModule.default || ResolverModule;
const api = apiModule.default || apiModule;

const resolver = new Resolver();

resolver.define('getTriage', async ({ payload, context }) => {
  const issueKey =
    (payload && payload.issueKey) ||
    (context && context.extension && context.extension.issue && context.extension.issue.key);

  if (!issueKey) {
    throw new Error('No issue key available to triage.');
  }

  // 1. Read the issue with every field the engine needs.
  const issueRes = await api.asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,description,labels,issuetype,priority,components,status,assignee,created,comment`
  );
  if (!issueRes.ok) {
    throw new Error(`Could not read issue ${issueKey} (Jira returned ${issueRes.status}).`);
  }
  const issueData = await issueRes.json();
  const engineInput = mapJiraIssueToEngineInput(issueData);

  // 2. Find Confluence pages linked from the issue and fetch their titles.
  const descriptionText = adfToText((issueData.fields || {}).description);
  const urls = extractConfluenceUrls(`${engineInput.summary}\n${descriptionText}`);
  const linkedPages = await resolveLinkedPages(urls, async (pageId) => {
    const pageRes = await api.asApp().requestConfluence(
      route`/wiki/rest/api/content/${pageId}?expand=title`
    );
    if (!pageRes.ok) throw new Error(`Confluence returned ${pageRes.status}`);
    const page = await pageRes.json();
    return { title: page.title };
  });

  // 3. Deterministic triage — same input, same output, every time.
  const result = triageIssue(engineInput, new Date());

  return {
    issueKey: result.key || issueKey,
    priority: { suggested: result.priority, score: result.score },
    summary: result.summary,
    reasons: result.reasons,
    actions: result.actions,
    signals: result.signals,
    linkedPages,
    nextStep: result.actions[0] || '',
  };
});

export const handler = resolver.getDefinitions();
