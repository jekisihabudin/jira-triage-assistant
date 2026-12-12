// Atlassian Document Format (ADF) -> plain text.
// Jira descriptions come back as ADF JSON; the triage engine needs text.
// Recursive walk: collect every text node, keep paragraph breaks.
// Hyperlink targets and smart-link (inlineCard/blockCard/embedCard) URLs
// are appended too: a Confluence runbook linked as "runbook" or pasted as
// a smart link carries its URL only in marks/attrs, never in the text,
// so text-only extraction would miss it entirely. Callers feeding the
// keyword engine pass { includeLinkUrls: false } instead: a URL slug like
// ".../Outage+payment+runbook" is link metadata, not prose, and must not
// manufacture keyword signals the issue text never stated.

/** Convert an ADF document (or null) to plain text. */
function adfToText(adf, options) {
  if (!adf) return '';
  if (typeof adf === 'string') return adf;
  const includeLinkUrls = !options || options.includeLinkUrls !== false;
  const lines = [];
  walk(adf, lines, includeLinkUrls);
  return lines
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function appendChunk(lines, chunk) {
  const last = lines.length - 1;
  if (last >= 0 && lines[last] !== undefined && !lines[last].endsWith('\n')) {
    lines[last] += chunk;
  } else {
    lines.push(chunk);
  }
}

function walk(node, lines, includeLinkUrls) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'text') {
    let chunk = node.text || '';
    const link = (Array.isArray(node.marks) ? node.marks : []).find(
      (m) => m && m.type === 'link' && m.attrs && m.attrs.href
    );
    if (includeLinkUrls && link && !chunk.includes(link.attrs.href)) {
      chunk += ' (' + link.attrs.href + ')';
    }
    appendChunk(lines, chunk);
    return;
  }
  // Mention and status (lozenge) nodes carry their visible text in attrs.
  if (node.type === 'mention' || node.type === 'status') {
    const label = node.attrs && node.attrs.text;
    if (label) appendChunk(lines, label);
    return;
  }
  if (
    node.type === 'inlineCard' ||
    node.type === 'blockCard' ||
    node.type === 'embedCard'
  ) {
    const url = node.attrs && node.attrs.url;
    if (includeLinkUrls && url) lines.push(' ' + url + ' ');
    return;
  }
  if (node.type === 'hardBreak') {
    lines.push('\n');
    return;
  }
  const children = Array.isArray(node.content) ? node.content : [];
  if (node.type === 'paragraph' || node.type === 'heading') {
    const start = lines.length;
    children.forEach((child) => walk(child, lines, includeLinkUrls));
    // Mark the end of the block so the next block starts on a new line.
    if (lines.length > start) lines.push('\n');
    return;
  }
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    children.forEach((child) => walk(child, lines, includeLinkUrls));
    return;
  }
  if (node.type === 'listItem') {
    lines.push('• ');
    children.forEach((child) => walk(child, lines, includeLinkUrls));
    lines.push('\n');
    return;
  }
  if (node.type === 'tableCell' || node.type === 'tableHeader') {
    children.forEach((child) => walk(child, lines, includeLinkUrls));
    lines.push(' | ');
    return;
  }
  if (node.type === 'tableRow') {
    children.forEach((child) => walk(child, lines, includeLinkUrls));
    lines.push('\n');
    return;
  }
  children.forEach((child) => walk(child, lines, includeLinkUrls));
}

module.exports = { adfToText };
