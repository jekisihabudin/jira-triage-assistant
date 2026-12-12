'use strict';

/**
 * Jira Triage Assistant — deterministic triage rules engine.
 *
 * Pure JavaScript, zero dependencies. Works in Node and in the browser.
 *
 * triageIssue(issue, now) -> {
 *   key, priority ('P0' | 'P1' | 'P2' | 'P3'), score,
 *   summary,        // one-paragraph triage summary
 *   actions,        // suggested next steps, in order
 *   reasons,        // human-readable score contributions
 *   signals         // detected keyword / label signals
 * }
 *
 * Scoring is fully deterministic: same input always gives the same output.
 * No LLM, no network, no randomness.
 */

// --- Signal vocabularies -------------------------------------------------

const CRITICAL_KEYWORDS = [
  'crash', 'data loss', 'security', 'vulnerability', 'vulnerabilities',
  'breach', 'outage', 'down', 'downtime', 'unavailable', 'payment', 'login',
  'log in',
  'corrupt', 'leak',
];

const MAJOR_KEYWORDS = [
  'slow', 'performance', 'timeout', 'timed out', 'error', 'fail', 'broken',
  'regression', 'memory', 'freeze', 'freezing', 'frozen', 'hang', 'hung',
];

const MINOR_KEYWORDS = [
  'typo', 'cosmetic', 'colour', 'color', 'docs', 'documentation', 'wording',
  'spelling',
];

const CRITICAL_LABELS = [
  'security', 'production', 'customer-facing', 'blocker', 'regression',
  'sev1', 'sev-1', 'p0', 'sev0', 'sev-0',
];

const MAJOR_LABELS = ['performance', 'ux', 'api', 'accessibility', 'mobile'];

// --- Scoring weights -----------------------------------------------------

const TYPE_SCORE = { incident: 40, bug: 20, story: 10, task: 5 };
const PRIORITY_SCORE = { highest: 30, high: 20, medium: 10, low: 0, lowest: -5 };

const CRITICAL_KEYWORD_POINTS = 25; // once, if any critical keyword matches
const MAJOR_KEYWORD_POINTS = 10; // once, if any major keyword matches
const MINOR_KEYWORD_POINTS = -15; // once, if any minor keyword matches
const CRITICAL_LABEL_POINTS = 10; // per label, capped at +20
const MAJOR_LABEL_POINTS = 5; // per label, capped at +10
const OLD_ISSUE_POINTS = 5; // open more than 30 days
const VERY_OLD_ISSUE_POINTS = 10; // open more than 90 days
const HOT_ISSUE_POINTS = 10; // more than 10 comments
const IGNORED_ISSUE_POINTS = 5; // zero comments and open more than 14 days
const UNASSIGNED_POINTS = 5;
const IN_PROGRESS_POINTS = -5; // already being worked on

// Priority bands (inclusive lower bounds).
const BANDS = [
  { min: 90, priority: 'P0' },
  { min: 55, priority: 'P1' },
  { min: 25, priority: 'P2' },
  { min: -Infinity, priority: 'P3' },
];

const PRIORITY_MEANING = {
  P0: 'drop everything and fix it now',
  P1: 'fix in the current sprint',
  P2: 'schedule in an upcoming sprint',
  P3: 'backlog — handle during grooming',
};

// --- Helpers ---------------------------------------------------------------

function lower(value) {
  return String(value == null ? '' : value).toLowerCase();
}

// Word-boundary keyword match, with common inflections allowed
// (crashes, failing, errors, slowly, corruption, failure, leakage).
// Plain substring matching false-positived on unrelated words:
// "change" contains "hang", "download"/"downtown" contain "down".
// A space in a keyword also matches a hyphen ("data loss" ~ "data-loss").
function keywordPattern(word) {
  const escaped = word
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/ /g, '[\\s-]+');
  return new RegExp(
    '(?<![a-z0-9])' + escaped +
      '(?:s|es|ed|ing|d|ly|ness|ion|ions|age|ure|ures)?(?![a-z0-9])'
  );
}

function containsAny(text, words) {
  return words.filter((w) => keywordPattern(w).test(text));
}

function joinList(items) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return items[0] + ' and ' + items[1];
  return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
}

function ageDays(issue, now) {
  if (!issue.created) return 0;
  const created = new Date(issue.created);
  if (Number.isNaN(created.getTime())) return 0;
  const diffMs = now.getTime() - created.getTime();
  if (diffMs <= 0) return 0;
  return Math.floor(diffMs / 86400000);
}

function priorityForScore(score) {
  for (const band of BANDS) {
    if (score >= band.min) return band.priority;
  }
  return 'P3';
}

// --- Core ------------------------------------------------------------------

function triageIssue(issue, now) {
  issue = issue && typeof issue === 'object' ? issue : {};
  const ref = now ? new Date(now) : new Date();
  const text = lower(issue.summary) + ' ' + lower(issue.description);
  // Dedupe: the same label twice must not score (or read) twice.
  const labels = [
    ...new Set(
      (Array.isArray(issue.labels) ? issue.labels : [])
        .map((l) => lower(l).trim())
        .filter(Boolean)
    ),
  ];
  // Jira Service Management names its system types "[System] Incident" etc.
  const type = lower(issue.type || 'Task').replace(/^\[system\]\s*/, '');
  const jiraPriority = lower(issue.priority || 'Medium');
  const status = lower(issue.status || 'To Do');
  // Jira status category key: 'new' | 'indeterminate' | 'done'. The name
  // alone misses custom/localised workflows ("Selesai", "In Review", ...).
  const statusCategory = lower(issue.statusCategory);
  const comments =
    typeof issue.comments === 'number' && Number.isFinite(issue.comments)
      ? issue.comments
      : 0;
  const age = ageDays(issue, ref);

  // Resolved issues need no triage — just verify and close.
  if (
    statusCategory === 'done' ||
    status === 'done' ||
    status === 'resolved' ||
    status === 'closed'
  ) {
    const statusLabel = issue.status ? status : 'done';
    return {
      key: issue.key || null,
      priority: 'P3',
      score: 0,
      summary:
        'This issue is already ' +
        statusLabel +
        '. No triage is needed; verify the fix and close it.',
      actions: ['Verify the fix and close the issue.'],
      reasons: ['status is ' + statusLabel + ' (no triage needed)'],
      signals: { critical: [], major: [], minor: [], duplicate: false },
    };
  }

  const reasons = [];
  let score = 0;

  // 1. Issue type.
  const typePoints = TYPE_SCORE[type] != null ? TYPE_SCORE[type] : TYPE_SCORE.task;
  score += typePoints;
  reasons.push('type ' + (issue.type || 'Task') + ' (' + (typePoints >= 0 ? '+' : '') + typePoints + ')');

  // 2. Reporter's Jira priority.
  const prioPoints = PRIORITY_SCORE[jiraPriority] != null ? PRIORITY_SCORE[jiraPriority] : 10;
  score += prioPoints;
  reasons.push(
    'Jira priority ' +
      (issue.priority || 'Medium') +
      ' (' +
      (prioPoints >= 0 ? '+' : '') +
      prioPoints +
      ')',
  );

  // 3. Keywords in summary + description (each category counted once).
  const criticalHits = containsAny(text, CRITICAL_KEYWORDS);
  const majorHits = containsAny(text, MAJOR_KEYWORDS);
  const minorHits = containsAny(text, MINOR_KEYWORDS);
  if (criticalHits.length > 0) {
    score += CRITICAL_KEYWORD_POINTS;
    reasons.push('critical keywords: ' + criticalHits.join(', ') + ' (+' + CRITICAL_KEYWORD_POINTS + ')');
  }
  if (majorHits.length > 0) {
    score += MAJOR_KEYWORD_POINTS;
    reasons.push('major keywords: ' + majorHits.join(', ') + ' (+' + MAJOR_KEYWORD_POINTS + ')');
  }
  if (minorHits.length > 0) {
    score += MINOR_KEYWORD_POINTS;
    reasons.push('minor keywords: ' + minorHits.join(', ') + ' (' + MINOR_KEYWORD_POINTS + ')');
  }

  // 4. Labels (per label, capped).
  const criticalLabelHits = labels.filter((l) => CRITICAL_LABELS.includes(l));
  const majorLabelHits = labels.filter((l) => MAJOR_LABELS.includes(l));
  const criticalLabelPoints = Math.min(criticalLabelHits.length * CRITICAL_LABEL_POINTS, 20);
  const majorLabelPoints = Math.min(majorLabelHits.length * MAJOR_LABEL_POINTS, 10);
  if (criticalLabelPoints > 0) {
    score += criticalLabelPoints;
    reasons.push(
      'critical labels: ' + criticalLabelHits.join(', ') + ' (+' + criticalLabelPoints +
        (criticalLabelHits.length * CRITICAL_LABEL_POINTS > criticalLabelPoints ? ', capped' : '') + ')'
    );
  }
  if (majorLabelPoints > 0) {
    score += majorLabelPoints;
    reasons.push(
      'major labels: ' + majorLabelHits.join(', ') + ' (+' + majorLabelPoints +
        (majorLabelHits.length * MAJOR_LABEL_POINTS > majorLabelPoints ? ', capped' : '') + ')'
    );
  }

  // 5. Age of the issue.
  if (age > 90) {
    score += VERY_OLD_ISSUE_POINTS;
    reasons.push('open for ' + age + ' days (+' + VERY_OLD_ISSUE_POINTS + ')');
  } else if (age > 30) {
    score += OLD_ISSUE_POINTS;
    reasons.push('open for ' + age + ' days (+' + OLD_ISSUE_POINTS + ')');
  }

  // 6. Discussion heat.
  if (comments > 10) {
    score += HOT_ISSUE_POINTS;
    reasons.push(comments + ' comments (+' + HOT_ISSUE_POINTS + ')');
  } else if (comments === 0 && age > 14) {
    score += IGNORED_ISSUE_POINTS;
    reasons.push('no comments after ' + age + ' days (+' + IGNORED_ISSUE_POINTS + ')');
  }

  // 7. Ownership and status.
  if (!issue.assignee) {
    score += UNASSIGNED_POINTS;
    reasons.push('unassigned (+' + UNASSIGNED_POINTS + ')');
  }
  if (status === 'in progress' || statusCategory === 'indeterminate') {
    score += IN_PROGRESS_POINTS;
    reasons.push(
      status === 'in progress'
        ? 'already in progress (' + IN_PROGRESS_POINTS + ')'
        : 'status "' + (issue.status || 'In Progress') +
            '" is in the In Progress category (' + IN_PROGRESS_POINTS + ')'
    );
  }

  // Duplicate detection: explicit label, or "same as" / "duplicate of" in text.
  const duplicate =
    labels.includes('duplicate') ||
    containsAny(text, ['same as', 'duplicate of']).length > 0;

  let priority = priorityForScore(score);
  if (duplicate && priority === 'P0') {
    priority = 'P1'; // a duplicate is never a P0
    // Explain the cap: otherwise the reasons sum to a P0 score next to a
    // P1 suggestion, which reads like an arithmetic error in the panel.
    reasons.push(
      'duplicate issue — capped at P1, never P0 (score ' + score + ' would otherwise be P0)'
    );
  }

  const needsInfo =
    (type === 'bug' || type === 'incident') &&
    lower(issue.description).trim().length < 80;

  const signals = {
    critical: criticalHits,
    major: majorHits,
    minor: minorHits,
    duplicate: duplicate,
  };

  return {
    key: issue.key || null,
    priority: priority,
    score: score,
    summary: buildSummary(issue, { score, priority, signals, age }),
    actions: buildActions(issue, { priority, signals, needsInfo, comments, age }),
    reasons: reasons,
    signals: signals,
  };
}

// --- Summary and actions ---------------------------------------------------

function buildSummary(issue, ctx) {
  const typeLabel = lower(issue.type || 'Task').replace(/^\[system\]\s*/, '');
  const components =
    Array.isArray(issue.components) && issue.components.length > 0
      ? issue.components.join(', ')
      : 'no specific component';
  const ageText =
    ctx.age === 0
      ? 'opened today'
      : 'open for ' + ctx.age + ' day' + (ctx.age === 1 ? '' : 's');

  let signalText;
  const signalParts = [];
  if (ctx.signals.critical.length > 0) {
    signalParts.push(joinList(ctx.signals.critical) + ' (critical)');
  }
  if (ctx.signals.major.length > 0) {
    signalParts.push(joinList(ctx.signals.major) + ' (major)');
  }
  if (ctx.signals.minor.length > 0) {
    signalParts.push(joinList(ctx.signals.minor) + ' (cosmetic)');
  }
  if (signalParts.length > 0) {
    signalText = 'Detected signals: ' + joinList(signalParts) + '.';
  } else {
    signalText = 'No outage, crash or performance signal was detected in the text.';
  }

  return (
    'This ' +
    typeLabel +
    ' in ' +
    components +
    ' was ' +
    ageText +
    '. ' +
    signalText +
    ' It scores ' +
    ctx.score +
    ' points and is triaged as ' +
    ctx.priority +
    ' — ' +
    PRIORITY_MEANING[ctx.priority] +
    '.'
  );
}

function buildActions(issue, ctx) {
  const actions = [];

  if (ctx.signals.duplicate) {
    actions.push('Mark as duplicate and link the original issue.');
  }

  if (ctx.priority === 'P0') {
    actions.push('Escalate to on-call immediately.');
    actions.push('Post a status update for affected users.');
  } else if (ctx.priority === 'P1') {
    actions.push('Add to the current sprint and assign an owner.');
  } else if (ctx.priority === 'P2') {
    actions.push('Schedule in an upcoming sprint.');
  } else {
    actions.push('Move to the backlog for grooming.');
  }

  if (!issue.assignee) {
    actions.push('Assign to the component owner.');
  }
  if (ctx.needsInfo) {
    actions.push('Ask the reporter for reproduction steps and expected behaviour.');
  }
  if (ctx.comments > 10) {
    actions.push('Review the latest comments for new context before acting.');
  }
  if (ctx.age > 90 && ctx.priority === 'P3') {
    actions.push("Consider closing as stale if nothing has changed.");
  }

  return actions;
}

// --- Exports -----------------------------------------------------------------

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { triageIssue, BANDS, PRIORITY_MEANING };
}
if (typeof window !== 'undefined') {
  window.JiraTriage = { triageIssue: triageIssue };
}

// Spec: docs/triage-rules.md in this repo. Keep the maintainer's master
// copy of the rules in sync when they change.
