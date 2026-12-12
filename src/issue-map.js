// Map a Jira REST issue response to the input shape of the shared
// deterministic triage engine (src/triage-engine.js, spec in
// ../triage-rules/RULES.md). Pure function — unit-tested in test/.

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
    description: adfToText(f.description),
    labels: Array.isArray(f.labels) ? f.labels : [],
    components: Array.isArray(f.components)
      ? f.components.map((c) => c.name).filter(Boolean)
      : [],
    status: (f.status && f.status.name) || 'To Do',
    created: f.created || null,
    comments:
      f.comment && typeof f.comment.total === 'number' ? f.comment.total : 0,
    assignee: (f.assignee && f.assignee.displayName) || null,
  };
}

module.exports = { mapJiraIssueToEngineInput };
