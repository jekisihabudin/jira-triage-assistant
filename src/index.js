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

// CommonJS on purpose: package.json must NOT have "type": "module".
// With type:module, Forge's webpack bundling produced a bundle whose
// handler the runtime could not invoke ("i[Q.functionName] is not a
// function", after an earlier "namespaceObject is not a constructor"
// from ESM/CJS interop on @forge/resolver). Plain require() of the
// CommonJS @forge packages is what Forge templates assume.
const Resolver = require('@forge/resolver').default;
const api = require('@forge/api').default;
const { route } = require('@forge/api');
const { triageIssue } = require('./triage-engine.js');
const { mapJiraIssueToEngineInput } = require('./issue-map.js');
const { adfToText } = require('./adf.js');
const { extractConfluenceUrls, resolveLinkedPages } = require('./confluence.js');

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

exports.handler = resolver.getDefinitions();
