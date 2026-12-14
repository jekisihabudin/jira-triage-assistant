// Jira Triage Assistant — Forge function (resolver).
//
// One resolver, one job: `getTriage` reads the current Jira issue (+ any
// Confluence pages linked from it) and returns a deterministic triage:
// a one-paragraph summary, a suggested priority (P0–P3) with reasons, and
// suggested next steps. No LLM calls, no paid services.
//
// The scoring rules live in src/triage-engine.js (spec:
// docs/triage-rules.md). The resolver only maps the Jira response into
// the engine's input shape (src/issue-map.js).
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
const { mapJiraIssueToEngineInput, issueKeyFromContext } = require('./issue-map.js');
const { adfToText } = require('./adf.js');
const { extractConfluenceUrls, resolveLinkedPages, hostOf } = require('./confluence.js');

const resolver = new Resolver();

resolver.define('getTriage', async ({ context }) => {
  // Context only, never the client payload: asApp() can read any issue
  // the app can see, so a payload-supplied key would let the panel be
  // pointed at an arbitrary issue instead of the one being viewed.
  const issueKey = issueKeyFromContext(context);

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
  // URL-inclusive conversion here (link extraction needs the URLs); the
  // engine input above deliberately excludes them from keyword scanning.
  const descriptionText = adfToText((issueData.fields || {}).description);
  const urls = extractConfluenceUrls(`${engineInput.summary}\n${descriptionText}`);
  // Titles are fetched from this site's Confluence only (page ids are
  // per-site), so links to other sites keep the generic title instead
  // of borrowing a same-id local page's title. The issue's `self` URL
  // carries this site's host.
  const ownHost = hostOf(issueData.self);
  const linkedPages = await resolveLinkedPages(urls, async (pageId) => {
    const pageRes = await api.asApp().requestConfluence(
      route`/wiki/rest/api/content/${pageId}?expand=title`
    );
    if (!pageRes.ok) throw new Error(`Confluence returned ${pageRes.status}`);
    const page = await pageRes.json();
    return { title: page.title };
  }, ownHost);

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
