// Unit tests for the Forge app's own code.
// Covered here: the Jira-response mapper (src/issue-map.js), the ADF
// converter (src/adf.js), the Confluence helpers (src/confluence.js)
// and keyword matching in the rule engine (src/triage-engine.js).
// Run: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const { mapJiraIssueToEngineInput } = require('../src/issue-map.js');
const { adfToText } = require('../src/adf.js');
const {
  extractConfluenceUrls,
  parsePageId,
  resolveLinkedPages,
} = require('../src/confluence.js');

// --- issue mapper ---

test('mapper turns a Jira REST issue into engine input', () => {
  const input = mapJiraIssueToEngineInput({
    key: 'PROJ-123',
    fields: {
      summary: 'Production is down',
      description: {
        type: 'doc',
        version: 1,
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Nobody can log in.' }] },
        ],
      },
      labels: ['production', 'blocker'],
      issuetype: { name: 'Incident' },
      priority: { name: 'Highest' },
      components: [{ name: 'Checkout' }, { name: 'Auth' }],
      status: { name: 'To Do' },
      assignee: { displayName: 'Ana' },
      created: '2026-12-10T10:00:00.000Z',
      comment: { total: 12 },
    },
  });
  assert.equal(input.key, 'PROJ-123');
  assert.equal(input.type, 'Incident');
  assert.equal(input.priority, 'Highest');
  assert.equal(input.description, 'Nobody can log in.');
  assert.deepEqual(input.labels, ['production', 'blocker']);
  assert.deepEqual(input.components, ['Checkout', 'Auth']);
  assert.equal(input.status, 'To Do');
  assert.equal(input.assignee, 'Ana');
  assert.equal(input.comments, 12);
});

test('mapper falls back safely when fields are missing', () => {
  const input = mapJiraIssueToEngineInput({ key: 'PROJ-1', fields: {} });
  assert.equal(input.type, 'Task');
  assert.equal(input.priority, 'Medium');
  assert.equal(input.description, '');
  assert.deepEqual(input.labels, []);
  assert.deepEqual(input.components, []);
  assert.equal(input.comments, 0);
  assert.equal(input.assignee, null);
});

test('mapper handles a null issue without throwing', () => {
  const input = mapJiraIssueToEngineInput(null);
  assert.equal(input.key, null);
  assert.equal(input.type, 'Task');
});

test('mapper survives null entries in components', () => {
  const input = mapJiraIssueToEngineInput({
    key: 'PROJ-2',
    fields: { components: [null, { name: 'Checkout' }, {}] },
  });
  assert.deepEqual(input.components, ['Checkout']);
});

// --- ADF ---

test('adfToText flattens paragraphs and list items', () => {
  const text = adfToText({
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'First line.' }],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'one' }] },
            ],
          },
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'two' }] },
            ],
          },
        ],
      },
    ],
  });
  assert.ok(text.includes('First line.'), 'paragraph kept');
  assert.ok(text.includes('one'), 'list item kept');
  assert.ok(text.includes('two'), 'list item kept');
  assert.equal(adfToText(null), '');
  assert.equal(adfToText('plain string'), 'plain string');
});

// --- Confluence helpers ---

test('extractConfluenceUrls finds wiki links and dedupes them', () => {
  const urls = extractConfluenceUrls(
    'See https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook and again https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook plus https://example.com/other'
  );
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes('/wiki/spaces/OPS/pages/123/'));
});

test('extractConfluenceUrls strips trailing punctuation from markdown links', () => {
  const urls = extractConfluenceUrls(
    'Runbook: [checkout](https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook).'
  );
  assert.deepEqual(urls, [
    'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook',
  ]);
});

test('parsePageId reads ids from path and query forms', () => {
  assert.equal(parsePageId('https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook'), '123');
  assert.equal(parsePageId('https://team.atlassian.net/wiki/pages/viewpage.action?pageId=456'), '456');
  assert.equal(parsePageId('https://team.atlassian.net/wiki/spaces/OPS/pages/Title'), null);
});

test('resolveLinkedPages keeps links it cannot read instead of failing', async () => {
  const pages = await resolveLinkedPages(
    [
      'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook',
      'https://team.atlassian.net/wiki/spaces/OPS/pages/NoIdHere',
    ],
    async (id) => {
      if (id === '123') return { title: 'Runbook' };
      throw new Error('403');
    }
  );
  assert.equal(pages[0].title, 'Runbook');
  assert.equal(pages[1].title, 'Linked Confluence page');
});

// --- audit fixes 2026-12-12 ---

const { triageIssue } = require('../src/triage-engine.js');
const { issueKeyFromContext } = require('../src/issue-map.js');
const { MAX_LINKED_PAGES } = require('../src/confluence.js');

function signalsFor(summary, description) {
  return triageIssue(
    { type: 'Task', priority: 'Medium', summary, description: description || '', labels: [], status: 'To Do', assignee: 'Ana', comments: 1 },
    new Date('2026-12-12T00:00:00Z')
  ).signals;
}

test('keywords do not false-positive inside other words', () => {
  // "change" contains "hang"; "download"/"downtown" contain "down".
  const s = signalsFor('Change the download page for downtown users', 'Exchange the handbook.');
  assert.deepEqual(s.major, []);
  assert.deepEqual(s.critical, []);
});

test('keywords still match whole words and inflections', () => {
  const s = signalsFor('App crashes and hangs', 'Login failing, errors everywhere, data-loss reported, downtime ongoing.');
  assert.ok(s.critical.includes('crash'));
  assert.ok(s.critical.includes('login'));
  assert.ok(s.critical.includes('data loss'));
  assert.ok(s.critical.includes('downtime'));
  assert.ok(s.major.includes('hang'));
  assert.ok(s.major.includes('fail'));
  assert.ok(s.major.includes('error'));
});

test('duplicate phrases need word boundaries too', () => {
  assert.equal(signalsFor('Same asset as before').duplicate, false);
  assert.equal(signalsFor('Duplicate of PROJ-1').duplicate, true);
});

test('adfToText surfaces hyperlink and smart-link URLs', () => {
  const text = adfToText({
    type: 'doc', version: 1,
    content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'See the ' },
        { type: 'text', text: 'runbook', marks: [{ type: 'link', attrs: { href: 'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook' } }] },
        { type: 'text', text: ' and ' },
        { type: 'inlineCard', attrs: { url: 'https://team.atlassian.net/wiki/spaces/OPS/pages/456/Postmortem' } },
      ] },
    ],
  });
  const urls = extractConfluenceUrls(text);
  assert.equal(urls.length, 2);
  assert.ok(urls[0].includes('/pages/123/'));
  assert.ok(urls[1].includes('/pages/456/'));
});

test('Confluence links are capped', async () => {
  const many = Array.from({ length: 8 }, (_, i) =>
    `https://team.atlassian.net/wiki/spaces/OPS/pages/${100 + i}/Page${i}`).join(' ');
  assert.equal(extractConfluenceUrls(many).length, MAX_LINKED_PAGES);
  let calls = 0;
  const pages = await resolveLinkedPages(many.split(' '), async () => { calls++; return { title: 'T' }; });
  assert.equal(pages.length, MAX_LINKED_PAGES);
  assert.equal(calls, MAX_LINKED_PAGES);
});

test('issue key comes from context only, validated', () => {
  assert.equal(issueKeyFromContext({ extension: { issue: { key: 'CS-1' } } }), 'CS-1');
  assert.equal(issueKeyFromContext(null), null);
  assert.equal(issueKeyFromContext({ extension: { issue: {} } }), null);
  assert.equal(issueKeyFromContext({ extension: { issue: { key: '../etc' } } }), null);
  assert.equal(issueKeyFromContext({ extension: { issue: { key: 42 } } }), null);
});

// --- audit fixes 2026-12-12 (second pass) ---

function triage(overrides) {
  return triageIssue(
    Object.assign(
      { type: 'Task', priority: 'Medium', summary: 'Routine work', description: '', labels: [], status: 'To Do', assignee: 'Ana', comments: 1 },
      overrides || {}
    ),
    new Date('2026-12-12T00:00:00Z')
  );
}

test('duplicate cap at P1 is explained in the reasons', () => {
  const r = triage({
    type: 'Incident', priority: 'Highest', summary: 'Outage: payment crash',
    labels: ['production', 'blocker', 'duplicate'], assignee: null,
  });
  assert.equal(r.priority, 'P1');
  assert.ok(r.score >= 90, 'score would otherwise be P0');
  assert.ok(r.reasons.some((x) => x.includes('capped at P1')), r.reasons.join(' | '));
});

test('labels are deduplicated and capped contributions say so', () => {
  const dup = triage({ labels: ['ux', 'UX'] });
  assert.ok(dup.reasons.some((x) => x === 'major labels: ux (+5)'), dup.reasons.join(' | '));
  const capped = triage({ labels: ['production', 'blocker', 'security'] });
  assert.ok(
    capped.reasons.some((x) => x.includes('critical labels:') && x.includes('(+20, capped)')),
    capped.reasons.join(' | ')
  );
});

test('engine survives malformed input instead of throwing', () => {
  assert.equal(triageIssue(null, new Date('2026-12-12T00:00:00Z')).priority, 'P3');
  assert.ok(triage({ labels: 'production', components: 'checkout', comments: NaN }).score >= 0);
});

test('status category drives done / in-progress for custom status names', () => {
  const done = triage({ status: 'Selesai', statusCategory: 'done' });
  assert.equal(done.score, 0);
  assert.ok(done.summary.includes('already selesai'));
  const review = triage({ status: 'In Review', statusCategory: 'indeterminate' });
  assert.ok(review.reasons.some((x) => x.includes('In Progress category (-5)')), review.reasons.join(' | '));
  const input = mapJiraIssueToEngineInput({
    key: 'PROJ-9',
    fields: { status: { name: 'In Review', statusCategory: { key: 'indeterminate' } } },
  });
  assert.equal(input.statusCategory, 'indeterminate');
});

test('JSM system incident type scores as an incident', () => {
  const r = triage({ type: '[System] Incident' });
  assert.ok(r.reasons[0].includes('(+40)'), r.reasons[0]);
  assert.ok(r.summary.startsWith('This incident '), r.summary);
});

test('"log in" matches the login keyword', () => {
  assert.ok(signalsFor('Users cannot log in since the deploy').critical.includes('log in'));
});

test('hyperlink URL slugs do not manufacture keyword signals', () => {
  const description = {
    type: 'doc', version: 1,
    content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'See the ' },
      { type: 'text', text: 'runbook', marks: [{ type: 'link', attrs: { href: 'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Outage+payment+crash+runbook' } }] },
    ] }],
  };
  const input = mapJiraIssueToEngineInput({ key: 'PROJ-10', fields: { summary: 'Routine', description } });
  assert.ok(!input.description.includes('Outage'), input.description);
  assert.deepEqual(triageIssue(input, new Date('2026-12-12T00:00:00Z')).signals.critical, []);
  // Link extraction still sees the URL via the default conversion.
  assert.equal(extractConfluenceUrls(adfToText(description)).length, 1);
});

test('adfToText keeps mention and status node text', () => {
  const text = adfToText({
    type: 'doc', version: 1,
    content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'ping ' },
      { type: 'mention', attrs: { id: '1', text: '@Ana' } },
      { type: 'text', text: ' — state ' },
      { type: 'status', attrs: { text: 'BLOCKED' } },
    ] }],
  });
  assert.ok(text.includes('@Ana'), text);
  assert.ok(text.includes('BLOCKED'), text);
});

test('extractConfluenceUrls handles bracket-wrapped and viewpage links', () => {
  assert.deepEqual(
    extractConfluenceUrls('see [https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook] end'),
    ['https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook']
  );
  assert.deepEqual(
    extractConfluenceUrls('old wiki: https://wiki.example.com/pages/viewpage.action?pageId=456'),
    ['https://wiki.example.com/pages/viewpage.action?pageId=456']
  );
});

test('typed URL slugs do not manufacture keyword signals', () => {
  // Same protection as hyperlink slugs, for URLs pasted as plain text:
  // the slug is link metadata, not something the reporter stated.
  const s = signalsFor(
    'See https://team.atlassian.net/wiki/spaces/OPS/pages/123/Outage+payment+crash+runbook',
    'Mirror at www.example.com/security-breach-login — routine follow-up.'
  );
  assert.deepEqual(s.critical, []);
  // Prose around a URL still counts, and duplicate phrases still work.
  assert.ok(signalsFor('Outage — runbook https://x.atlassian.net/wiki/spaces/OPS/pages/9/Runbook').critical.includes('outage'));
  assert.equal(signalsFor('Duplicate of https://team.atlassian.net/browse/PROJ-1').duplicate, true);
});

// --- audit fixes 2026-12-13 ---

test('adfToText keeps paragraphs after a codeBlock on their own lines', () => {
  // Common bug-report shape: prose, stack trace in a codeBlock, prose.
  // The paragraph after the codeBlock used to merge into the code line
  // and every following paragraph collapsed with it, destroying the
  // word boundaries keyword matching needs.
  const description = {
    type: 'doc', version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Checkout is failing.' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'payment failed' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'login broken' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'outage now' }] },
    ],
  };
  const text = adfToText(description, { includeLinkUrls: false });
  assert.ok(text.includes('payment failed\n'), text);
  assert.ok(text.includes('login broken'), text);
  assert.ok(!text.includes('failedlogin'), text);
  const input = mapJiraIssueToEngineInput({ key: 'PROJ-11', fields: { summary: 'Routine', description } });
  const signals = triageIssue(input, new Date('2026-12-12T00:00:00Z')).signals;
  assert.ok(signals.critical.includes('payment'), JSON.stringify(signals));
  assert.ok(signals.critical.includes('login'), JSON.stringify(signals));
  assert.ok(signals.critical.includes('outage'), JSON.stringify(signals));
  assert.ok(signals.major.includes('fail'), JSON.stringify(signals));
  assert.ok(signals.major.includes('broken'), JSON.stringify(signals));
});

test('same Confluence page in different URL forms is listed once', async () => {
  const text = [
    'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook',
    'https://team.atlassian.net/wiki/spaces/OPS/pages/123',
    'https://team.atlassian.net/wiki/pages/viewpage.action?pageId=123',
    // Same page id on another site is a different page — keep it.
    'https://other.atlassian.net/wiki/spaces/OPS/pages/123/Runbook',
    'https://team.atlassian.net/wiki/spaces/OPS/pages/456/Postmortem',
  ].join(' ');
  const urls = extractConfluenceUrls(text);
  assert.equal(urls.length, 3, urls.join(' | '));
  assert.ok(urls[0].endsWith('/pages/123/Runbook'), 'first form wins');
  // Duplicates must not consume the cap and push out distinct pages.
  const dupHeavy = Array.from({ length: MAX_LINKED_PAGES }, (_, i) =>
    `https://team.atlassian.net/wiki/spaces/OPS/pages/123/Slug${i}`).join(' ') +
    ' https://team.atlassian.net/wiki/spaces/OPS/pages/456/Postmortem';
  assert.equal(extractConfluenceUrls(dupHeavy).length, 2);
  // resolveLinkedPages dedupes too, so it never fetches one page twice.
  let calls = 0;
  const pages = await resolveLinkedPages(text.split(' '), async () => { calls++; return { title: 'T' }; });
  assert.equal(pages.length, 3);
  assert.equal(calls, 3);
});

test('status category is authoritative over the status name', () => {
  // "Resolved" in the In Progress category (awaiting verification) is
  // not done — it still needs triage, with the in-progress adjustment.
  const awaiting = triage({
    type: 'Incident', priority: 'Highest', summary: 'Outage: payment crash',
    status: 'Resolved', statusCategory: 'indeterminate',
  });
  assert.ok(awaiting.score > 0, 'not short-circuited as done');
  assert.ok(
    awaiting.reasons.some((x) => x.includes('In Progress category (-5)')),
    awaiting.reasons.join(' | ')
  );
  // A done-sounding name in the To Do category is not done either.
  assert.ok(triage({ status: 'Done', statusCategory: 'new' }).score > 0);
  // And "In Progress" miscategorised as To Do earns no -5.
  const miscategorised = triage({ status: 'In Progress', statusCategory: 'new' });
  assert.ok(!miscategorised.reasons.some((x) => x.includes('-5')), miscategorised.reasons.join(' | '));
  // Without a category, the name still drives both (fallback preserved).
  assert.equal(triage({ status: 'Resolved' }).score, 0);
  assert.ok(triage({ status: 'In Progress' }).reasons.some((x) => x === 'already in progress (-5)'));
});

test('invalid now does not leak NaN into the summary', () => {
  const r = triageIssue(
    { type: 'Task', priority: 'Medium', summary: 'Routine', description: '', labels: [], status: 'To Do', assignee: 'Ana', comments: 1, created: '2026-01-01T00:00:00Z' },
    'not-a-date'
  );
  assert.ok(!r.summary.includes('NaN'), r.summary);
  assert.ok(Number.isFinite(r.score));
});

test('foreign-site Confluence links are never resolved by local page id', async () => {
  // Page ids are per-site: fetching another site's id 123 from this
  // site's Confluence returns an unrelated local page, whose title was
  // then shown as the linked page's title. Same for Server/DC
  // viewpage.action links. Foreign links keep the generic title.
  let calls = 0;
  const pages = await resolveLinkedPages(
    [
      'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook',
      'https://other.atlassian.net/wiki/spaces/OPS/pages/123/Runbook',
      'https://wiki.example.com/pages/viewpage.action?pageId=456',
    ],
    async (id) => { calls++; return { title: 'Local page ' + id }; },
    'team.atlassian.net'
  );
  assert.equal(calls, 1, 'only the same-site page is fetched');
  assert.equal(pages[0].title, 'Local page 123');
  assert.equal(pages[1].title, 'Linked Confluence page');
  assert.equal(pages[2].title, 'Linked Confluence page');
  // Unknown own host (null) fetches nothing rather than guessing.
  const unknown = await resolveLinkedPages(
    ['https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook'],
    async () => { calls++; return { title: 'T' }; },
    null
  );
  assert.equal(calls, 1);
  assert.equal(unknown[0].title, 'Linked Confluence page');
  // Blog-post URLs carry the id after the date and resolve too.
  assert.equal(
    parsePageId('https://team.atlassian.net/wiki/spaces/OPS/blog/2026/01/01/123456/Outage+notes'),
    '123456'
  );
});

test('adfToText keeps expand titles and caption boundaries', () => {
  const description = {
    type: 'doc', version: 1,
    content: [
      { type: 'expand', attrs: { title: 'Outage details' }, content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'body text' }] },
      ] },
      { type: 'mediaSingle', content: [
        { type: 'media', attrs: { id: '1', type: 'file' } },
        { type: 'caption', content: [{ type: 'text', text: 'login screen' }] },
      ] },
      { type: 'paragraph', content: [{ type: 'text', text: 'after caption' }] },
    ],
  };
  const text = adfToText(description, { includeLinkUrls: false });
  assert.ok(text.includes('Outage details'), text);
  assert.ok(!text.includes('screenafter'), text);
  const input = mapJiraIssueToEngineInput({ key: 'PROJ-12', fields: { summary: 'Routine', description } });
  const signals = triageIssue(input, new Date('2026-12-12T00:00:00Z')).signals;
  assert.ok(signals.critical.includes('outage'), JSON.stringify(signals));
  assert.ok(signals.critical.includes('login'), JSON.stringify(signals));
});

test('custom priority names and underscore labels score as intended', () => {
  // Renamed Jira priorities used to fall through to the Medium default.
  assert.ok(triage({ priority: 'Critical' }).reasons.some((x) => x === 'Jira priority Critical (+30)'));
  assert.ok(triage({ priority: 'Urgent' }).reasons.some((x) => x === 'Jira priority Urgent (+20)'));
  assert.ok(triage({ priority: 'Trivial' }).reasons.some((x) => x === 'Jira priority Trivial (-5)'));
  assert.ok(triage({ priority: 'Whatever' }).reasons.some((x) => x === 'Jira priority Whatever (+10)'));
  // Jira labels cannot contain spaces; underscore spellings must match.
  const r = triage({ labels: ['customer_facing', 'sev_1', 'customer-facing'] });
  assert.ok(
    r.reasons.some((x) => x.includes('critical labels: customer-facing, sev-1 (+20)')),
    r.reasons.join(' | ')
  );
});

test('duplicate detection needs an assertion about another issue', () => {
  // "Same as yesterday" describes a continuing problem, not a duplicate:
  // flagging it capped a P0 at P1 and advised marking it duplicate.
  const hot = {
    type: 'Incident', priority: 'Highest', summary: 'Outage: payment crash',
    labels: ['production', 'blocker'], assignee: null,
  };
  const continuing = triage({ ...hot, description: 'Same as yesterday, still down for everyone.' });
  assert.equal(continuing.signals.duplicate, false);
  assert.equal(continuing.priority, 'P0');
  assert.ok(!continuing.actions.some((a) => a.includes('Mark as duplicate')));
  // Negated and questioned mentions are not assertions.
  assert.equal(signalsFor('This is not a duplicate of CS-9; new outage.').duplicate, false);
  assert.equal(signalsFor('Is this a duplicate of CS-9?').duplicate, false);
  assert.equal(signalsFor('Same issue as before the release.').duplicate, false);
  // Real assertions still count, in their common forms.
  assert.equal(signalsFor('Duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('This duplicates CS-9.').duplicate, true);
  assert.equal(signalsFor('This is a duplicate.').duplicate, true);
  assert.equal(signalsFor('Same as CS-9').duplicate, true);
  assert.equal(signalsFor('Same issue as the original issue').duplicate, true);
  assert.equal(signalsFor('Duplicate of an earlier report about the same email.').duplicate, true);
  // The label stays authoritative even if the text argues otherwise.
  assert.equal(triage({ labels: ['duplicate'], summary: 'Not a duplicate of CS-9' }).signals.duplicate, true);
});

test('extractConfluenceUrls keeps balanced brackets in page slugs', () => {
  // "Runbook (v2)" -> slug Runbook_(v2): the final ")" is part of the
  // URL, in plain text and inside a markdown wrapper alike. Unmatched
  // wrappers and sentence punctuation still come off.
  assert.deepEqual(
    extractConfluenceUrls('see https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook_(v2) end'),
    ['https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook_(v2)']
  );
  assert.deepEqual(
    extractConfluenceUrls('[runbook](https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook_(v2)).'),
    ['https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook_(v2)']
  );
  assert.deepEqual(
    extractConfluenceUrls('(see https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook)'),
    ['https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook']
  );
});

test('duplicate negation only counts in the same clause', () => {
  // A negation in an earlier clause does not negate the assertion:
  // these used to be missed, so a duplicate kept P0 with no
  // mark-as-duplicate action.
  assert.equal(signalsFor('Not urgent, duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('Not a blocker, but duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('No, this is a duplicate of CS-9').duplicate, true);
  // Negation in the same clause still cancels the assertion.
  assert.equal(signalsFor('This is not a duplicate of CS-9').duplicate, false);
  assert.equal(signalsFor("This isn't a duplicate of CS-9").duplicate, false);
  assert.equal(signalsFor('It is not in any way a duplicate of CS-9').duplicate, false);
});

test('"sign in" and "vulnerable" are critical signals like login/vulnerability', () => {
  assert.ok(signalsFor('Users cannot sign in since the deploy').critical.includes('sign in'));
  assert.ok(signalsFor('Sign-in page is blank').critical.includes('sign in'));
  assert.ok(signalsFor('Signin broken for all users').critical.includes('signin'));
  assert.ok(signalsFor('The app is vulnerable to XSS').critical.includes('vulnerable'));
});

test('extractConfluenceUrls strips markdown wrappers around pasted URLs', () => {
  const url = 'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook';
  assert.deepEqual(extractConfluenceUrls('see `' + url + '` end'), [url]);
  assert.deepEqual(extractConfluenceUrls('**' + url + '**'), [url]);
  assert.deepEqual(extractConfluenceUrls('|' + url + '|'), [url]);
});

test('bare-domain URL slugs and email addresses do not manufacture keyword signals', () => {
  // The typed-URL strip only covered https:// and www. forms: a pasted
  // bare-domain runbook link (no scheme) still leaked its slug into
  // keyword scanning, and so did an email local part.
  const s = signalsFor(
    'Runbook: demo.atlassian.net/wiki/spaces/OPS/pages/123/Outage+payment+crash',
    'Mail outage@example.com or see status.example.com:443/outage-payment for the link.'
  );
  assert.deepEqual(s.critical, []);
  assert.deepEqual(s.major, []);
  // The same words as prose still count.
  assert.ok(signalsFor('Outage: payment crash for all users').critical.includes('outage'));
});

test('bare-domain Confluence links are extracted and same-site hosts resolve', async () => {
  // A Confluence link pasted without a scheme was invisible to the
  // panel, and an explicit default port / userinfo made a same-site
  // link look foreign, so its title was never fetched.
  assert.deepEqual(
    extractConfluenceUrls(
      'see demo.atlassian.net/wiki/spaces/OPS/pages/123/Runbook and ' +
        'https://demo.atlassian.net/wiki/spaces/OPS/pages/123'
    ),
    ['https://demo.atlassian.net/wiki/spaces/OPS/pages/123/Runbook']
  );
  const pages = await resolveLinkedPages(
    [
      'https://demo.atlassian.net:443/wiki/spaces/OPS/pages/123/Runbook',
      'https://ana@demo.atlassian.net/wiki/spaces/OPS/pages/456/Guide',
    ],
    async (id) => ({ title: 'Page ' + id }),
    'demo.atlassian.net'
  );
  assert.deepEqual(pages.map((p) => p.title), ['Page 123', 'Page 456']);
});

test('custom issue type names score as their canonical type', () => {
  // Renamed/custom Jira types used to fall through to the Task score:
  // a "Major Incident" triaged as backlog (+5) and a "Defect" scored
  // below a Story. Priority names already had aliases; types did not.
  assert.ok(triage({ type: 'Major Incident' }).reasons.some((x) => x === 'type Major Incident (+40)'));
  assert.ok(triage({ type: '[System] Major Incident' }).reasons.some((x) => x.includes('(+40)')));
  assert.ok(triage({ type: 'Defect' }).reasons.some((x) => x === 'type Defect (+20)'));
  assert.ok(triage({ type: 'User Story' }).reasons.some((x) => x === 'type User Story (+10)'));
  assert.ok(triage({ type: 'Change' }).reasons.some((x) => x === 'type Change (+5)'));
  // A Defect with a thin description needs reproduction steps, like a Bug.
  assert.ok(
    triage({ type: 'Defect', description: 'It broke.' }).actions.some((a) =>
      a.includes('reproduction steps')
    )
  );
});

test('missing space after a period does not eat keyword signals', () => {
  // The bare-domain strip treated any dotted pair as a link, so prose
  // typed without a space after the period ("Payment.failed for all
  // users", "Login.broken after deploy") was deleted wholesale and
  // lost its critical + major signals (+35) — enough to drop a P1
  // to P3. Only dotted names ending in a plausible TLD are links.
  const s = signalsFor('Payment.failed for all users', 'Login.broken after the deploy. Checkout is down.');
  assert.ok(s.critical.includes('payment'), JSON.stringify(s));
  assert.ok(s.critical.includes('login'), JSON.stringify(s));
  assert.ok(s.critical.includes('down'), JSON.stringify(s));
  assert.ok(s.major.includes('fail'), JSON.stringify(s));
  assert.ok(s.major.includes('broken'), JSON.stringify(s));
  // TLDs that are also English words must not eat prose either.
  assert.ok(signalsFor('Payment failed.in production').major.includes('fail'));
  assert.ok(signalsFor('App crashed.it happens daily').critical.includes('crash'));
  // Real bare-domain links (known TLD, with or without a path) are
  // still stripped, slug and subdomain alike.
  const linked = signalsFor(
    'Runbook: demo.atlassian.net/wiki/spaces/OPS/pages/123/Outage+payment+crash',
    'Mirror at outage.example.com and status.example.co.id:443/outage-payment — routine.'
  );
  assert.deepEqual(linked.critical, []);
  assert.deepEqual(linked.major, []);
});

// --- audit fixes 2026-12-13 (second pass) ---

test('"down" in UI phrases is not an outage, auth/timeout inflections count', () => {
  // "Drop-down menu overlaps footer" scored critical (+25) and triaged
  // P1: the outage keyword "down" also matches UI prose. The phrases
  // below are navigation/layout language, not a service being down.
  for (const summary of [
    'Drop-down menu overlaps the footer',
    'Scroll down button is misaligned',
    'Count down timer shows the wrong date',
    'Pull-down refresh is janky',
    'Down arrow key does nothing',
  ]) {
    assert.deepEqual(signalsFor(summary).critical, [], summary);
  }
  // A real outage phrasing still counts, and other signals in a UI
  // phrase issue still count on their own.
  assert.ok(signalsFor('Checkout is down for all users').critical.includes('down'));
  assert.ok(signalsFor('Drop-down menu crashes the page').critical.includes('crash'));
  // Inflections of the auth/timeout signals were missed entirely:
  // "logged in" is the same signal as "login", "times out" as "timeout".
  assert.ok(signalsFor('Users cannot stay logged in').critical.includes('logged in'));
  assert.ok(signalsFor('Users get signed in then kicked out').critical.includes('signed in'));
  assert.ok(signalsFor('Logging in takes forever').critical.includes('logging in'));
  assert.ok(signalsFor('The request times out on load').major.includes('times out'));
  assert.ok(signalsFor('Page keeps timing out').major.includes('timing out'));
});

test('non-Confluence /wiki/ links are not listed as Confluence pages', () => {
  // Any URL containing /wiki/ used to be extracted, so a Wikipedia or
  // GitHub-wiki link was shown in the panel under "Linked Confluence
  // pages" with a generic title. Only Confluence URL shapes count:
  // /wiki/spaces|pages|display|x|blog/... and viewpage.action links.
  const urls = extractConfluenceUrls(
    'Refs: https://en.wikipedia.org/wiki/Outage ' +
      'https://github.com/foo/bar/wiki/Runbook ' +
      'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook ' +
      'https://team.atlassian.net/wiki/x/AbC123 ' +
      'https://team.atlassian.net/wiki/display/OPS/Runbook'
  );
  assert.deepEqual(urls, [
    'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Runbook',
    'https://team.atlassian.net/wiki/x/AbC123',
    'https://team.atlassian.net/wiki/display/OPS/Runbook',
  ]);
});

test('assignee without a display name still counts as assigned', () => {
  // Jira can return an assignee with only an accountId (privacy
  // settings hide the name): the mapper turned that into null, so the
  // engine added "unassigned (+5)" and an assign-it action for an
  // issue that already has an owner.
  const input = mapJiraIssueToEngineInput({
    key: 'PROJ-13',
    fields: { assignee: { accountId: 'abc123', displayName: '' } },
  });
  assert.ok(input.assignee, 'assignee preserved');
  const r = triageIssue(
    { ...input, summary: 'Routine', description: '', labels: [], comments: 1 },
    new Date('2026-12-12T00:00:00Z')
  );
  assert.ok(!r.reasons.some((x) => x.includes('unassigned')), r.reasons.join(' | '));
});

test('adfToText keeps media alt text and emoji, "dup of" is a duplicate', () => {
  // Screenshot alt text is visible/accessible prose ("payment error
  // screenshot") and emoji carry text/shortName; both were dropped.
  const text = adfToText({
    type: 'doc', version: 1,
    content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'Outage ' },
        { type: 'emoji', attrs: { shortName: ':warning:', text: '⚠️' } },
      ] },
      { type: 'mediaSingle', content: [
        { type: 'media', attrs: { id: '1', type: 'file', alt: 'payment error screenshot' } },
      ] },
      { type: 'paragraph', content: [{ type: 'text', text: 'after media' }] },
    ],
  }, { includeLinkUrls: false });
  assert.ok(text.includes('⚠️'), text);
  assert.ok(text.includes('payment error screenshot'), text);
  assert.ok(!text.includes('screenshotafter'), text);
  // The common shorthand assertion counts like "duplicate of".
  assert.equal(signalsFor('Dup of CS-9, closing this one').duplicate, true);
  assert.equal(signalsFor('This is not a dup of CS-9').duplicate, false);
});

test('"marked/closing as duplicate" counts, and a duplicate gets no sprint action', () => {
  // The standard Jira resolution phrasings were missed, so a duplicate
  // outage kept its P0 and the panel said "escalate to on-call".
  assert.equal(signalsFor('Marked as duplicate.').duplicate, true);
  assert.equal(signalsFor('Closing as duplicate').duplicate, true);
  assert.equal(signalsFor('Closing this as a duplicate').duplicate, true);
  assert.equal(signalsFor('Resolved as duplicate of the earlier report').duplicate, true);
  assert.equal(signalsFor('Duplicated in CS-9').duplicate, true);
  // Negated/questioned forms still do not count, and a defect ABOUT
  // duplicate tickets being created is not itself a duplicate.
  assert.equal(signalsFor('Not marked as duplicate').duplicate, false);
  assert.equal(signalsFor('Should this be marked as duplicate?').duplicate, false);
  assert.equal(signalsFor('Duplicate tickets are being created by the form').duplicate, false);
  // A duplicate must not also be told to join the sprint / backlog /
  // get an owner: marking it duplicate is the whole next step.
  const r = triageIssue(
    { type: 'Incident', priority: 'Highest', summary: 'Checkout outage, marked as duplicate',
      description: 'x'.repeat(100), labels: ['production', 'blocker'],
      assignee: null, comments: 12, status: 'To Do' },
    new Date('2026-12-12T00:00:00Z')
  );
  assert.equal(r.priority, 'P1'); // capped, never P0
  assert.deepEqual(r.actions, ['Mark as duplicate and link the original issue.']);
});

test('Confluence Server/DC display and spaces links are extracted', () => {
  // Cloud pages live under /wiki/... but Server/DC links use
  // /display/SPACE/Title and /spaces/SPACE/pages/<id>/... (often behind
  // a /confluence context path): they were silently dropped from the
  // panel, unlike viewpage.action links which already worked.
  const urls = extractConfluenceUrls(
    'Runbook: https://wiki.example.com/display/OPS/Checkout+Runbook ' +
      'mirror https://wiki.example.com/confluence/display/OPS/Checkout+Runbook ' +
      'page https://wiki.example.com/spaces/OPS/pages/12345/Runbook ' +
      'ctx https://wiki.example.com/confluence/spaces/OPS/pages/12345/Runbook ' +
      'personal https://wiki.example.com/display/~ana/My+Notes ' +
      'not-confluence https://en.wikipedia.org/wiki/Outage ' +
      'https://example.com/display/ops/lowercase-space'
  );
  assert.deepEqual(urls, [
    'https://wiki.example.com/display/OPS/Checkout+Runbook',
    'https://wiki.example.com/spaces/OPS/pages/12345/Runbook',
    'https://wiki.example.com/display/~ana/My+Notes',
  ]);
  // The spaces/pages form carries a parseable id (deduped with the
  // context-path copy above, same host + id).
  assert.equal(parsePageId(urls[1]), '12345');
});

test('duplicate assertion pointing at a browse URL counts', () => {
  // URL stripping for keyword scanning also ate the issue key a
  // duplicate assertion pointed at: "same as <browse URL>" was not a
  // duplicate (kept its P0, no mark-as-duplicate action) while the
  // same sentence with a bare key was. The browse key is the one
  // part of the URL that is prose-equivalent; slugs still must not
  // manufacture keyword signals.
  assert.equal(
    signalsFor('Same as https://team.atlassian.net/browse/CS-9, checkout outage').duplicate,
    true
  );
  assert.equal(
    signalsFor('Dup of https://team.atlassian.net/browse/CS-9 — outage').duplicate,
    true
  );
  assert.equal(
    signalsFor('Same as team.atlassian.net/browse/CS-9, outage').duplicate,
    true
  );
  assert.deepEqual(
    signalsFor('See https://team.atlassian.net/browse/CS-9 for the runbook').critical,
    []
  );
  assert.deepEqual(
    signalsFor('See https://team.atlassian.net/wiki/spaces/OPS/pages/9/Outage+payment').critical,
    []
  );
});

test('"time out" and "time-out" are major signals like timeout', () => {
  // timed out / times out / timing out were listed, but the base
  // form was not: "requests time out" and "checkout time-out" scored
  // as if nothing was wrong.
  assert.ok(signalsFor('Requests time out after 30 seconds').major.includes('time out'));
  assert.ok(signalsFor('Checkout time-out on every order').major.includes('time out'));
});

// --- audit fixes 2026-12-13 (third pass) ---

test('duplicate assertion pointing at this issue itself is not a duplicate', () => {
  // The original issue often records the copies: "CS-10 is a duplicate
  // of CS-9" written on CS-9 itself flagged CS-9 as the duplicate,
  // capped it at P1 and told the triager to mark the original closed.
  const own = triage({
    key: 'CS-9', type: 'Incident', priority: 'Highest',
    summary: 'Checkout outage, payment down',
    description: 'CS-10 is a duplicate of CS-9. Same as CS-9 reports keep arriving.',
    labels: ['production', 'blocker'], assignee: null,
  });
  assert.equal(own.signals.duplicate, false);
  assert.equal(own.priority, 'P0');
  assert.ok(!own.actions.some((a) => a.includes('Mark as duplicate')));
  // Pointing at a different issue still counts, including via browse URL,
  // and a self-reference does not mask a real assertion elsewhere.
  assert.equal(triage({ key: 'CS-9', summary: 'Duplicate of CS-10' }).signals.duplicate, true);
  assert.equal(
    triage({ key: 'CS-9', summary: 'Same as https://team.atlassian.net/browse/CS-9' }).signals.duplicate,
    false
  );
  assert.equal(
    triage({ key: 'CS-9', summary: 'Duplicate of CS-9. Also duplicate of CS-10.' }).signals.duplicate,
    true
  );
  // No key known: assertions count as before.
  assert.equal(signalsFor('Duplicate of CS-9').duplicate, true);
});

test('"slows down" is performance, not an outage; deep ADF and Confluence dedupe', () => {
  // "App slows down after an hour" scored critical (+25) for "down" on
  // top of major "slow": a performance report triaged like an outage.
  const s = signalsFor('App slows down after an hour');
  assert.deepEqual(s.critical, []);
  assert.ok(s.major.includes('slow'));
  assert.deepEqual(signalsFor('Checkout slowed down at peak').critical, []);
  assert.ok(signalsFor('Checkout is down and slow').critical.includes('down'));
  // Pathologically nested ADF (pasted nested expands/quotes) overflowed
  // the stack and took the whole panel down with it.
  let node = { type: 'text', text: 'payment down' };
  for (let i = 0; i < 20000; i++) node = { type: 'paragraph', content: [node] };
  assert.equal(typeof adfToText({ type: 'doc', content: [node] }), 'string');
  // The same display-form page pasted with host casing / prefix /
  // trailing-slash variants listed three times, wasting cap slots.
  const urls = extractConfluenceUrls(
    'https://DEMO.atlassian.net/wiki/display/OPS/Runbook ' +
      'https://demo.atlassian.net/display/OPS/Runbook ' +
      'https://demo.atlassian.net/wiki/display/OPS/Runbook/'
  );
  assert.equal(urls.length, 1);
});

// --- audit fix 2026-12-13 (fourth pass) ---

test('ADF link/smart-link to another issue keeps its key for duplicate detection', () => {
  // The engine text excludes link URLs (slugs must not manufacture
  // keyword signals), but a /browse/<KEY> href is prose-equivalent:
  // "Same as [this one](…/browse/CS-9)" and "Same as <smart link>"
  // dropped the key entirely, so the duplicate was missed, kept its
  // P0 and the panel said "escalate to on-call". The plain-text URL
  // form was already fixed in the engine; the ADF form was not.
  const viaAdf = (nodes) =>
    triageIssue(
      mapJiraIssueToEngineInput({
        key: 'CS-10',
        fields: {
          summary: 'Checkout outage, payment crash',
          issuetype: { name: 'Incident' },
          priority: { name: 'Highest' },
          status: { name: 'To Do', statusCategory: { key: 'new' } },
          assignee: { displayName: 'Ana' },
          created: '2026-12-13T00:00:00.000Z',
          comment: { total: 0 },
          description: {
            type: 'doc', version: 1,
            content: [{ type: 'paragraph', content: nodes }],
          },
        },
      }),
      new Date('2026-12-13T12:00:00.000Z')
    );
  const hyperlink = viaAdf([
    { type: 'text', text: 'Same as ' },
    { type: 'text', text: 'this one', marks: [{ type: 'link', attrs: { href: 'https://team.atlassian.net/browse/CS-9' } }] },
  ]);
  assert.equal(hyperlink.signals.duplicate, true);
  assert.equal(hyperlink.priority, 'P1'); // capped, never P0
  assert.ok(hyperlink.actions[0].includes('Mark as duplicate'));
  const smartLink = viaAdf([
    { type: 'text', text: 'Same as ' },
    { type: 'inlineCard', attrs: { url: 'https://team.atlassian.net/browse/CS-9' } },
  ]);
  assert.equal(smartLink.signals.duplicate, true);
  // A link to this issue itself is not a duplicate assertion.
  const own = viaAdf([
    { type: 'text', text: 'Same as ' },
    { type: 'text', text: 'this one', marks: [{ type: 'link', attrs: { href: 'https://team.atlassian.net/browse/CS-10' } }] },
  ]);
  assert.equal(own.signals.duplicate, false);
  const ownDupOf = viaAdf([
    { type: 'text', text: 'Duplicate of ' },
    { type: 'text', text: 'this one', marks: [{ type: 'link', attrs: { href: 'https://team.atlassian.net/browse/CS-10' } }] },
  ]);
  assert.equal(ownDupOf.signals.duplicate, false);
  // The demonstrative filler alone is still not an assertion.
  assert.equal(signalsFor('Same as this issue yesterday, still down').duplicate, false);
  // Non-browse link slugs still manufacture no keyword signals.
  const slug = adfToText(
    { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'runbook', marks: [{ type: 'link', attrs: { href: 'https://team.atlassian.net/wiki/spaces/OPS/pages/123/Outage+payment+crash' } }] },
    ] }] },
    { includeLinkUrls: false }
  );
  assert.equal(slug, 'runbook');
});

// --- audit fix 2026-12-13 (negated keyword mentions) ---

test('negated keyword mentions do not manufacture signals', () => {
  // "No outage reported, just a typo" triaged as critical +25 (P2 for a
  // footer typo) and "Not a crash, just slow" as P1: keyword matching
  // ignored explicit negation right next to the keyword.
  assert.deepEqual(signalsFor('No outage reported, just a typo in the footer').critical, []);
  assert.deepEqual(signalsFor('No outage reported, just a typo in the footer').minor, ['typo']);
  assert.deepEqual(signalsFor('Not a crash, just slow').critical, []);
  assert.ok(signalsFor('Not a crash, just slow').major.includes('slow'));
  assert.deepEqual(signalsFor('Payment is not down; wording tweak').critical, ['payment']);
  assert.deepEqual(signalsFor('There is no data loss, only spelling').critical, []);
  assert.deepEqual(signalsFor('App never crashes and does not hang').critical, []);
  assert.deepEqual(signalsFor('App never crashes and does not hang').major, []);
  assert.deepEqual(signalsFor('Make checkout crash-free').critical, []);
  assert.deepEqual(signalsFor('Not a typo: payment is down').minor, []);
  // A second, non-negated mention of the same keyword still counts.
  assert.ok(signalsFor('No outage in EU. US outage ongoing.').critical.includes('outage'));
  assert.ok(signalsFor('No crash on web, but the app crash is real.').critical.includes('crash'));
  // Negation of a desired action is the problem, not its absence:
  // these must stay critical.
  assert.ok(signalsFor('No payment possible for anyone').critical.includes('payment'));
  assert.ok(signalsFor('Users cannot login').critical.includes('login'));
  assert.ok(signalsFor('No, this is a crash on startup').critical.includes('crash'));
  assert.ok(signalsFor('Not urgent: crash on startup').critical.includes('crash'));
  // Absence of a safeguard is a real issue, not a negated event.
  assert.ok(signalsFor('No error handling in the importer').major.includes('error'));
  assert.ok(signalsFor('Requests run without timeout configured').major.includes('timeout'));
});

// --- audit fix 2026-12-13 (negation with intervening words) ---

test('negated mentions with intervening words, affirming duplicate idioms', () => {
  // Negation was only honoured immediately next to the keyword, so
  // natural phrasings manufactured critical signals for a typo issue.
  assert.deepEqual(signalsFor('Footer typo, without any outage').critical, []);
  assert.deepEqual(signalsFor('Footer typo, no reported outage').critical, []);
  assert.deepEqual(signalsFor('Users are not experiencing an outage, just a typo').critical, []);
  assert.deepEqual(signalsFor('Release is free from crashes, only a typo').critical, []);
  assert.deepEqual(signalsFor('Checkout is not currently down; wording tweak').critical, []);
  // A second, non-negated mention still counts, and a missing
  // safeguard is still a real issue.
  assert.ok(signalsFor('No reported outage in EU. US outage ongoing.').critical.includes('outage'));
  assert.ok(signalsFor('No reported error handling in the importer').major.includes('error'));
  assert.ok(signalsFor('No payment possible for anyone').critical.includes('payment'));
  // Affirming idioms contain a negation word but assert the duplicate:
  // "no doubt / not only a duplicate" was treated as negated, so the
  // duplicate kept its P0 and never got the mark-as-duplicate action.
  assert.equal(signalsFor('No doubt this is a duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('Not only a duplicate of CS-9, also stale').duplicate, true);
  assert.equal(signalsFor('Not a duplicate of CS-9').duplicate, false);
});

// --- audit fix 2026-12-13 (hedged duplicate / Confluence dedupe) ---

test('hedged or questioned duplicate mentions are not assertions', () => {
  // A hedged mention ("possible duplicate", "check if...") was treated
  // as an assertion: it capped a P0 at P1 and replaced every action
  // with "mark as duplicate", suppressing escalation for an outage
  // nobody had confirmed was a duplicate. The "?" form was already
  // excluded; summaries often drop the question mark.
  assert.equal(signalsFor('Possible duplicate of CS-9, checkout outage').duplicate, false);
  assert.equal(signalsFor('Check if this is a duplicate of CS-9').duplicate, false);
  assert.equal(signalsFor('Might be a duplicate of CS-9').duplicate, false);
  assert.equal(signalsFor('Is this a duplicate of CS-9').duplicate, false);
  assert.equal(signalsFor('Suspected duplicate of CS-9, payment down').duplicate, false);
  assert.equal(signalsFor('Duplicate of CS-9 possibly').duplicate, false);
  // Plain assertions still count, including after a hedged clause.
  assert.equal(signalsFor('Duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('This is a duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('Possibly stale, duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('No doubt this is a duplicate of CS-9').duplicate, true);
});

test('Confluence display links dedupe across query, fragment and scheme', () => {
  // The same display-form page pasted with a share query, a fragment
  // and the http form listed three times and could consume the whole
  // MAX_LINKED_PAGES cap, pushing real pages out of the panel.
  const urls = extractConfluenceUrls(
    'https://demo.atlassian.net/wiki/display/OPS/Runbook?src=share ' +
      'http://demo.atlassian.net/wiki/display/OPS/Runbook ' +
      'https://demo.atlassian.net/wiki/display/OPS/Runbook#section ' +
      'https://demo.atlassian.net/wiki/display/OPS/Other'
  );
  assert.deepEqual(urls, [
    'https://demo.atlassian.net/wiki/display/OPS/Runbook?src=share',
    'https://demo.atlassian.net/wiki/display/OPS/Other',
  ]);
});

// --- audit fix 2026-12-13 sore-2 (compound negation / duplicate hedge) ---

test('negated compound events do not manufacture signals', () => {
  // "No payment failures, just a typo" scored critical+major: negation
  // was only honoured when it sat directly before an event noun, so a
  // modifier keyword in between ("payment failures", "security
  // breach") manufactured signals for a cosmetic issue.
  assert.deepEqual(signalsFor('No payment failures reported, just a typo').critical, []);
  assert.deepEqual(signalsFor('No payment failures reported, just a typo').major, []);
  assert.deepEqual(signalsFor('No login errors, just a typo').critical, []);
  assert.deepEqual(signalsFor('No security breach, just a typo').critical, []);
  assert.deepEqual(signalsFor('No security vulnerabilities found, just a typo').critical, []);
  assert.deepEqual(signalsFor('Without payment errors, just cosmetic').critical, []);
  assert.deepEqual(signalsFor('Free from login errors, just a typo').critical, []);
  assert.deepEqual(signalsFor('No performance issues, just wording').major, []);
  // The same phrases without negation still count, a second
  // non-negated mention still counts, and negating a desired action
  // or a safeguard still counts.
  assert.ok(signalsFor('Payment failures for all users').critical.includes('payment'));
  assert.ok(signalsFor('Payment failures for all users').major.includes('fail'));
  assert.ok(signalsFor('No payment failures in EU. US payment failures ongoing.').critical.includes('payment'));
  assert.ok(signalsFor('No payment possible for anyone').critical.includes('payment'));
  assert.ok(signalsFor('No payment error handling in checkout').major.includes('error'));
});

test('question-form and imperative duplicate hedges are not assertions', () => {
  // "Could this be a duplicate of CS-9" (summary, no "?") and
  // "Verify duplicate of CS-9" were treated as assertions, capping a
  // P0 at P1 and replacing escalation with "mark as duplicate".
  assert.equal(signalsFor('Could this be a duplicate of CS-9, checkout outage').duplicate, false);
  assert.equal(signalsFor('Might this be a duplicate of CS-9').duplicate, false);
  assert.equal(signalsFor('Could the outage be a duplicate of CS-9').duplicate, false);
  assert.equal(signalsFor('Verify duplicate of CS-9').duplicate, false);
  assert.equal(signalsFor('Duplicate of CS-9, possibly').duplicate, false);
  // Plain assertions still count.
  assert.equal(signalsFor('Duplicate of CS-9').duplicate, true);
  assert.equal(signalsFor('This is a duplicate of CS-9').duplicate, true);
});
