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
  'vulnerable', 'breach', 'outage', 'down', 'downtime', 'unavailable',
  'payment', 'login', 'log in', 'logged in', 'logging in',
  'sign in', 'signed in', 'signing in', 'signin',
  'corrupt', 'leak',
];

const MAJOR_KEYWORDS = [
  'slow', 'performance', 'timeout', 'time out', 'timed out', 'times out',
  'timing out', 'error', 'fail', 'broken',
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
// Custom/renamed Jira types are common, and without aliases they fell
// through to the Task score: a "Major Incident" triaged as backlog
// (+5) and a "Defect" scored below a Story. Unknown types still
// default to Task.
const TYPE_ALIASES = {
  'major incident': 'incident',
  'production incident': 'incident',
  'incident report': 'incident',
  defect: 'bug',
  'sub-bug': 'bug',
  'user story': 'story',
  'sub-task': 'task',
  subtask: 'task',
};
// Jira priority schemes are customisable, and renamed priorities are
// common ("Critical", "Blocker", "Trivial", ...). Without the aliases
// every custom name fell through to the Medium default (+10), so a
// "Critical" issue scored like a Medium one and a "Trivial" one scored
// higher than a Low. Unknown names still default to Medium.
const PRIORITY_SCORE = {
  highest: 30, critical: 30, blocker: 30,
  high: 20, urgent: 20, major: 20,
  medium: 10, normal: 10,
  low: 0, minor: 0,
  lowest: -5, trivial: -5,
};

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

// Explicitly negated mentions are not signals: "no outage reported,
// just a typo" triaged a footer typo as critical, and "not a crash,
// just slow" as P1. Negation is only recognised next to the keyword
// (a bounded set of intervening words is allowed: "without any
// outage", "no reported outage", "not experiencing an outage",
// "free from crashes", "not currently down"), and only in forms
// where it negates the event/state itself — negating a desired
// action is the problem ("no payment possible", "users cannot
// login" stay critical), and absence of a safeguard is a real issue
// ("no error handling", "without timeout configured" still count).
// A keyword counts if ANY mention of it is not negated ("no outage
// in EU. US outage ongoing.").
const EVENT_NOUNS = new Set([
  'crash', 'outage', 'downtime', 'data loss', 'breach', 'leak',
  'vulnerability', 'vulnerabilities', 'error', 'regression', 'timeout',
  'time out', 'freeze', 'hang', 'typo', 'cosmetic', 'spelling', 'wording',
]);
const STATE_OR_EVENT_VERBS = new Set([
  'down', 'unavailable', 'broken', 'slow', 'corrupt', 'vulnerable',
  'frozen', 'hung', 'crash', 'fail', 'hang', 'freeze', 'freezing',
  'leak', 'error', 'timeout', 'time out', 'timed out', 'times out',
  'timing out',
]);
const SAFEGUARD_AFTER =
  /^\s+(?:handling|reporting|detection|alerts?|tests?|configured|configuration|settings?|monitoring|logging|protection|recovery|prevention|scanning|checks?|validation)\b/;
// Compound events: a modifier keyword in front of an event noun
// ("payment failures", "security breach", "login errors") is one
// negated event when the negation sits before the modifier —
// honouring only negation directly before the event noun meant
// "no payment failures, just a typo" scored critical+major. The
// modifier list is bounded so an unrelated word between the
// negation and the event ("no users reported an outage") does not
// negate it, and a safeguard after the event ("no payment error
// handling") still counts.
const EVENT_AFTER =
  /^\s+(?:errors?|failures?|issues?|problems?|breach(?:es)?|vulnerabilit(?:y|ies)|outages?|downtime|crash(?:es)?|leaks?|incidents?|disruptions?|interruptions?)\b/;
const EVENT_MODIFIER =
  '(?:security|payment|login|sign[\\s-]in|signin|performance|memory|data|' +
  'system|service|production|customer|checkout|auth|authentication|' +
  'network|server|database|api|app|application|website|site|platform|users?)';
const NEGATED_PREFIX =
  /\b(?:no|without|zero|never)\s+(?:(?:sign|evidence|reports?)\s+of\s+)?(?:any\s+|an?\s+|the\s+)?(?:reported\s+|known\s+|confirmed\s+|observed\s+|detected\s+|current\s+|ongoing\s+|further\s+)?$/;
const FREE_PREFIX = /\bfree\s+(?:from|of)\s+(?:any\s+)?$/;
const NOT_A_PREFIX = /\bnot\s+an?\s+$/;
const EXPERIENCING_PREFIX =
  /\bnot\s+(?:currently\s+)?(?:experiencing|seeing|observing|reporting|having)\s+(?:any\s+|an?\s+|the\s+)?$/;
const NEGATED_MODIFIER_PREFIX = new RegExp(
  '\\b(?:no|without|zero|never)\\s+(?:any\\s+|an?\\s+|the\\s+)?' +
    '(?:reported\\s+|known\\s+|confirmed\\s+|observed\\s+|detected\\s+|current\\s+|ongoing\\s+|further\\s+)?' +
    EVENT_MODIFIER + '\\s+$'
);
const FREE_MODIFIER_PREFIX = new RegExp(
  '\\bfree\\s+(?:from|of)\\s+(?:any\\s+)?' + EVENT_MODIFIER + '\\s+$'
);
const NOT_A_MODIFIER_PREFIX = new RegExp(
  '\\bnot\\s+an?\\s+' + EVENT_MODIFIER + '\\s+$'
);
const EXPERIENCING_MODIFIER_PREFIX = new RegExp(
  '\\bnot\\s+(?:currently\\s+)?(?:experiencing|seeing|observing|reporting|having)\\s+(?:any\\s+|an?\\s+|the\\s+)?' +
    EVENT_MODIFIER + '\\s+$'
);

function isNegatedMention(text, match, word) {
  const before = text.slice(Math.max(0, match.index - 48), match.index);
  const after = text.slice(match.index + match[0].length);
  if (/^-free\b/.test(after)) return true; // "crash-free", "error-free"
  if (/\bnon-$/.test(before)) return true; // "non-payment issue"
  if (/\bnot\s+an?\s+$/.test(before)) return true; // "not a crash/typo"
  if (
    EVENT_NOUNS.has(word) &&
    (NEGATED_PREFIX.test(before) ||
      EXPERIENCING_PREFIX.test(before) ||
      FREE_PREFIX.test(before)) &&
    !SAFEGUARD_AFTER.test(after)
  ) {
    // "no outage", "without any downtime", "no reported outage",
    // "no sign of a leak", "not experiencing an outage",
    // "free from crashes"
    return true;
  }
  // Compound event, modifier side: "no payment failures" — the
  // negation precedes the modifier keyword and an event noun
  // follows it. "No payment possible" has no event noun after it,
  // so negating a desired action still counts.
  const eventAfter = after.match(EVENT_AFTER);
  if (
    eventAfter &&
    !SAFEGUARD_AFTER.test(after.slice(eventAfter[0].length)) &&
    (NEGATED_PREFIX.test(before) ||
      FREE_PREFIX.test(before) ||
      NOT_A_PREFIX.test(before) ||
      EXPERIENCING_PREFIX.test(before))
  ) {
    return true;
  }
  // Compound event, event side: "no security breach" — the negation
  // and a bounded modifier precede the event noun ("fail" covers
  // "failures", which is not in EVENT_NOUNS).
  if (
    (EVENT_NOUNS.has(word) || word === 'fail') &&
    !SAFEGUARD_AFTER.test(after) &&
    (NEGATED_MODIFIER_PREFIX.test(before) ||
      FREE_MODIFIER_PREFIX.test(before) ||
      NOT_A_MODIFIER_PREFIX.test(before) ||
      EXPERIENCING_MODIFIER_PREFIX.test(before))
  ) {
    return true;
  }
  if (
    STATE_OR_EVENT_VERBS.has(word) &&
    /\b(?:not|never|no\s+longer)\s+(?:currently\s+|actually\s+|really\s+)?$/.test(before)
  ) {
    return true; // "is not down", "not currently down", "never crashes"
  }
  if (
    STATE_OR_EVENT_VERBS.has(word) &&
    /[a-z]n['’]t\s+(?:currently\s+|actually\s+|really\s+)?$/.test(before)
  ) {
    return true; // "isn't down", "doesn't crash" (but "can't login" stays)
  }
  return false;
}

function containsAny(text, words) {
  return words.filter((w) => {
    const pattern = new RegExp(keywordPattern(w).source, 'g');
    for (const match of text.matchAll(pattern)) {
      if (!isNegatedMention(text, match, w)) return true;
    }
    return false;
  });
}

// Duplicate assertions in prose. A bare "same as" is not one: "same as
// yesterday, still down" describes a continuing outage, and flagging it
// capped a P0 at P1 and told the triager to mark it duplicate. "Same
// as" only counts when it points at another issue (a key, #123, or "the
// original issue"-style reference). Negated ("not a duplicate of CS-9")
// and questioned ("is this a duplicate of CS-9?") mentions are not
// assertions either. The `duplicate` label stays authoritative.
// A negation only counts in the same clause as the phrase: scanning
// the whole sentence lead-in meant "Not urgent, duplicate of CS-9"
// and "No, this is a duplicate of CS-9" were missed, so a duplicate
// kept its P0 and never got the mark-as-duplicate action.
function isDuplicateText(text, ownKey) {
  // An assertion pointing at this issue itself is not one: the
  // original issue often records the copies ("CS-10 is a duplicate
  // of CS-9" written on CS-9), and flagging it capped the original
  // at P1 and told the triager to mark it duplicate. Capture group 1
  // is the target key when the assertion names one.
  // A demonstrative filler may sit between the phrase and the key —
  // above all from ADF links, where the anchor text precedes the key
  // the converter appends: "same as [this one](…/browse/CS-9)"
  // reaches here as "same as this one cs-9" and was missed.
  const filler = '(?:(?:this|that)\\s+(?:one|issue|bug|report|ticket)\\s+)?';
  const patterns = [
    new RegExp('\\bduplicate of(?:\\s+' + filler + '([a-z][a-z0-9_]*-\\d+)\\b)?', 'g'),
    new RegExp('\\bdup of\\s+' + filler + '([a-z][a-z0-9_]*-\\d+)\\b', 'g'),
    /\bduplicates\s+([a-z][a-z0-9_]*-\d+)\b/g,
    /\b(?:is|was) an? duplicate\b/g,
    // Standard resolution phrasings ("marked/closing as duplicate",
    // "duplicated in CS-9") were missed, so a duplicate outage kept
    // its P0 and the panel said "escalate to on-call". A bare
    // "duplicate ticket" is NOT an assertion: "duplicate tickets are
    // being created" describes a defect, not this issue.
    /\b(?:marked|closing|closed|resolved|flagged)(?:\s+(?:this|it))?\s+as\s+(?:an?\s+)?duplicate\b/g,
    new RegExp('\\bduplicated\\s+(?:in|as)\\s+' + filler + '([a-z][a-z0-9_]*-\\d+)\\b', 'g'),
    new RegExp('\\bsame (?:(?:issue|bug|report|ticket) )?as\\s+(?:' + filler + '([a-z][a-z0-9_]*-\\d+)|#\\d+|(?:the\\s+)?(?:original|earlier|previous|other|another)\\s+(?:issue|bug|report|ticket))\\b', 'g'),
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match[1] && ownKey && match[1] === ownKey) continue;
      // "...is a duplicate of CS-9" / "marked as duplicate of CS-9":
      // the keyless patterns above still point at this issue itself.
      const ofTarget = text
        .slice(match.index + match[0].length)
        .match(new RegExp('^\\s+of\\s+' + filler + '([a-z][a-z0-9_]*-\\d+)\\b'));
      if (ofTarget && ownKey && ofTarget[1] === ownKey) continue;
      const before = text.slice(0, match.index);
      const sentenceStart = Math.max(
        before.lastIndexOf('.'), before.lastIndexOf('!'),
        before.lastIndexOf('?'), before.lastIndexOf(';'),
        before.lastIndexOf('\n')
      );
      const leadIn = before.slice(sentenceStart + 1);
      // Negation scope = the clause containing the phrase: text after
      // the last clause separator (comma/colon) or contrast ("but").
      const clause = leadIn.split(/[,;:]|\bbut\b/).pop();
      // Affirming idioms contain a negation word but assert the
      // duplicate ("no doubt this is a duplicate of CS-9", "not only
      // a duplicate of CS-9"): strip them before the negation test,
      // or the duplicate keeps its P0.
      const clauseNoIdiom = clause.replace(
        /\b(?:no\s+(?:doubt|question)|not\s+(?:only|just))\b/g, ' '
      );
      if (/\b(?:not|no|never|isn['’]?t|aren['’]?t|wasn['’]?t)\b/.test(clauseNoIdiom)) continue;
      // Hedged/questioned mentions are not assertions either, and
      // summaries often drop the "?": "Possible duplicate of CS-9",
      // "Check if this is a duplicate", "Is this a duplicate of CS-9"
      // capped a P0 at P1 and replaced escalation with "mark as
      // duplicate" for an outage nobody had confirmed was a copy.
      // Scope is the same clause as negation, so "Possibly stale,
      // duplicate of CS-9" still counts.
      if (
        /\b(?:possible|possibly|potential|potentially|suspected|maybe|might|could\s+be|may\s+be)\b/.test(clause) ||
        /\b(?:check|verify|confirm)\s+(?:if|whether)\b/.test(clause) ||
        /^\s*(?:is|are|was|were)\s+(?:this|it|that|these)\b/.test(clause) ||
        // Question form without the "?" and bare imperatives:
        // "Could this be a duplicate of CS-9" / "Verify duplicate
        // of CS-9" ask for a check, they do not assert one.
        /\b(?:could|might|would|should|may)\s+(?:\w+\s+){0,3}?be\b/.test(clause) ||
        /^\s*(?:check|verify|confirm)\s*$/.test(clause)
      ) continue;
      if (/^\s*,?\s*(?:possibly|maybe)\b/.test(text.slice(match.index + match[0].length))) continue;
      const rest = text.slice(match.index);
      const sentenceEnd = rest.search(/[.!?\n]/);
      if (sentenceEnd >= 0 && rest[sentenceEnd] === '?') continue;
      return true;
    }
  }
  return false;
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
  if (!(diffMs > 0)) return 0; // future-dated, or NaN from a bad `now`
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
  const parsedRef = now ? new Date(now) : new Date();
  // An invalid `now` must not leak NaN into the summary ("open for NaN days").
  const ref = Number.isNaN(parsedRef.getTime()) ? new Date() : parsedRef;
  // URLs are link metadata, not prose: a pasted runbook URL whose slug
  // says "Outage+payment+crash" must not manufacture keyword signals.
  // (Hyperlink/smart-link URLs are already excluded upstream in the
  // mapper; this covers URLs typed as plain text in summary/description.
  // Link extraction for Confluence happens separately, before this.)
  // A /browse/<KEY> URL is the one link whose tail is prose-equivalent:
  // "same as https://…/browse/CS-9" points at another issue exactly
  // like "same as CS-9", and stripping the whole URL ate the key the
  // duplicate assertion needed. Keep the (canonical uppercase) key,
  // drop the rest of the URL so slugs still manufacture nothing.
  const keepBrowseKey = (url) => {
    const m = url.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)(?![A-Za-z0-9_-])/);
    return m ? ' ' + m[1] + ' ' : ' ';
  };
  const rawText =
    (issue.summary == null ? '' : String(issue.summary)) +
    ' ' +
    (issue.description == null ? '' : String(issue.description));
  const text = rawText
    .replace(/(?:https?:\/\/|www\.)\S+/gi, keepBrowseKey)
    // Bare-domain links and email addresses are link metadata too: a
    // pasted "demo.atlassian.net/wiki/.../Outage+payment" runbook or
    // "outage@example.com" must not manufacture signals either. But a
    // dotted pair is only a link when it ends in a plausible TLD:
    // prose typed without a space after the period ("Payment.failed
    // for all users") is not a domain, and stripping it ate the
    // critical + major signals whole.
    .replace(/\S+@\S+/g, ' ')
    .replace(
      /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|id|app|dev|ai|xyz|info|biz|tv|cc|uk|de|jp|au|ca|fr|nl|sg|ph|vn|th|br|es|se|fi|dk|pl|cn|kr|tw|hk|nz|za|mx|gov|edu|internal|local|corp|lan|intranet)\b(?::\d+)?(?:[/?#]\S*)?/gi,
      keepBrowseKey
    )
    .toLowerCase()
    // "down" is an outage signal ("checkout is down"), but the same
    // word in UI prose ("drop-down menu", "scroll down button",
    // "count down timer") is navigation language: it manufactured a
    // critical +25 and triaged a cosmetic menu bug as P1. Strip those
    // phrases only; other signals in the same text still count.
    .replace(
      /\b(?:drop|scroll|count|pull|push|write|fall|fell|calm|upside)[\s-]+down\b/g,
      ' '
    )
    .replace(/\bdown[\s-]+(?:arrow|button|key|vote)\b/g, ' ')
    // "App slows down after an hour" is a performance report, not an
    // outage: keep the major "slow" signal, drop the critical "down".
    .replace(/\b(slow|slows|slowed|slowing)[\s-]+down\b/g, '$1');
  // Dedupe: the same label twice must not score (or read) twice.
  // Jira labels cannot contain spaces, so multi-word labels are written
  // with underscores as often as hyphens ("customer_facing", "sev_1"):
  // normalise underscores to hyphens or those labels never match the
  // signal lists below.
  const labels = [
    ...new Set(
      (Array.isArray(issue.labels) ? issue.labels : [])
        .map((l) => lower(l).trim().replace(/_/g, '-'))
        .filter(Boolean)
    ),
  ];
  // Jira Service Management names its system types "[System] Incident" etc.
  const rawType = lower(issue.type || 'Task').trim().replace(/^\[system\]\s*/, '').trim();
  const type = TYPE_ALIASES[rawType] || rawType;
  const jiraPriority = lower(issue.priority || 'Medium').trim();
  const status = lower(issue.status || 'To Do').trim();
  // Jira status category key: 'new' | 'indeterminate' | 'done'. The name
  // alone misses custom/localised workflows ("Selesai", "In Review", ...).
  const statusCategory = lower(issue.statusCategory);
  const comments =
    typeof issue.comments === 'number' && Number.isFinite(issue.comments)
      ? issue.comments
      : 0;
  const age = ageDays(issue, ref);

  // The status category is authoritative when present — it is what Jira
  // boards and reports use. The name is only a fallback for input with
  // no category: a "Resolved" status in the In Progress category (a
  // common awaiting-verification workflow) is not done, and an
  // "In Progress" status miscategorised as To Do is not being worked on.
  const hasCategory = ['new', 'indeterminate', 'done'].includes(statusCategory);
  const isDone = hasCategory
    ? statusCategory === 'done'
    : status === 'done' || status === 'resolved' || status === 'closed';
  const isInProgress = hasCategory
    ? statusCategory === 'indeterminate'
    : status === 'in progress';

  // Resolved issues need no triage — just verify and close.
  if (isDone) {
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
  if (isInProgress) {
    score += IN_PROGRESS_POINTS;
    reasons.push(
      status === 'in progress'
        ? 'already in progress (' + IN_PROGRESS_POINTS + ')'
        : 'status "' + (issue.status || 'In Progress') +
            '" is in the In Progress category (' + IN_PROGRESS_POINTS + ')'
    );
  }

  // Duplicate detection: explicit label, or a duplicate assertion in text.
  const duplicate =
    labels.includes('duplicate') ||
    isDuplicateText(text, lower(issue.key).trim() || null);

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
  const typeLabel = lower(issue.type || 'Task').trim().replace(/^\[system\]\s*/, '').trim();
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
    // Marking it duplicate is the whole next step: also telling the
    // triager to add it to the sprint / backlog and assign an owner
    // contradicted the duplicate verdict.
    return ['Mark as duplicate and link the original issue.'];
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
