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
