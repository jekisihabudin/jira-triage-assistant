// Unit tests for the Forge app's own code (not the shared rule engine —
// that engine is tested by ../triage-rules/test.js, 6/6 passing).
// Covered here: the Jira-response mapper (src/issue-map.js), the ADF
// converter (src/adf.js) and the Confluence helpers (src/confluence.js).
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
