// Map a Jira REST issue response to the input shape of the deterministic
// triage engine (src/triage-engine.js, spec in docs/triage-rules.md).
// Pure functions — unit-tested in test/.

const { adfToText } = require('./adf.js');

/**
 * @param {object} issueData — GET /rest/api/3/issue/{key} response
 *   (fields: summary, description, labels, issuetype, priority,
 *   components, status, assignee, created, comment)
 * @returns engine input for triageIssue(issue, now)
 */
function mapJiraIssueToEngineInput(issueData) {
  const f = (issueData && issueData.fields) || {};
  return {
    key: (issueData && issueData.key) || null,
    type: (f.issuetype && f.issuetype.name) || 'Task',
    priority: (f.priority && f.priority.name) || 'Medium',
    summary: f.summary || '',
    // No link URLs in the engine text: a hyperlink slug must not create
    // keyword signals. The resolver extracts Confluence links separately
    // from a URL-inclusive conversion of the same ADF.
    description: adfToText(f.description, { includeLinkUrls: false }),
    labels: Array.isArray(f.labels)
      ? f.labels.filter((l) => typeof l === 'string')
      : [],
    components: Array.isArray(f.components)
      ? f.components
          .map((c) => c && c.name)
          .filter((name) => typeof name === 'string' && name)
      : [],
    status: (f.status && f.status.name) || 'To Do',
    // 'new' | 'indeterminate' | 'done' — survives custom/localised
    // status names that the engine cannot recognise by name alone.
    statusCategory:
      (f.status && f.status.statusCategory && f.status.statusCategory.key) ||
      null,
    created: f.created || null,
    comments:
      f.comment && typeof f.comment.total === 'number' ? f.comment.total : 0,
    // An assignee can carry only an accountId when privacy settings
    // hide the name; that issue still has an owner, so it must not
    // fall through to the engine's "unassigned" signal.
    assignee:
      (f.assignee &&
        (f.assignee.displayName || f.assignee.accountId || 'Assigned')) ||
      null,
  };
}

/**
 * Issue key from the Forge invocation context ONLY.
 * The resolver must never trust a client-supplied payload issueKey:
 * asApp() reads would then let any panel invocation read an arbitrary
 * issue the app can see, not just the one being viewed. Returns the
 * validated key, or null when the context has none.
 */
function issueKeyFromContext(context) {
  const key =
    context &&
    context.extension &&
    context.extension.issue &&
    context.extension.issue.key;
  if (typeof key !== 'string') return null;
  return /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key) ? key : null;
}

module.exports = { mapJiraIssueToEngineInput, issueKeyFromContext };
