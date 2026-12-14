// Atlassian Document Format (ADF) -> plain text.
// Jira descriptions come back as ADF JSON; the triage engine needs text.
// Recursive walk: collect every text node, keep paragraph breaks.
// Hyperlink targets and smart-link (inlineCard/blockCard/embedCard) URLs
// are appended too: a Confluence runbook linked as "runbook" or pasted as
// a smart link carries its URL only in marks/attrs, never in the text,
// so text-only extraction would miss it entirely. Callers feeding the
// keyword engine pass { includeLinkUrls: false } instead: a URL slug like
// ".../Outage+payment+runbook" is link metadata, not prose, and must not
// manufacture keyword signals the issue text never stated. The one
// exception is a /browse/<KEY> href: its key is prose-equivalent
// ("Same as [this one](…/browse/CS-9)"), so the key alone is kept or
// the duplicate assertion loses the issue it points at.

/** Convert an ADF document (or null) to plain text. */
function adfToText(adf, options) {
  if (!adf) return '';
  if (typeof adf === 'string') return adf;
  const includeLinkUrls = !options || options.includeLinkUrls !== false;
  const lines = [];
  walk(adf, lines, includeLinkUrls, 0);
  return lines
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Issue key from a /browse/<KEY> URL, or null. Mirrors the engine's
// keepBrowseKey for plain-text URLs (src/triage-engine.js).
function browseKey(url) {
  const m = String(url || '').match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)(?![A-Za-z0-9_-])/);
  return m ? m[1] : null;
}

function appendChunk(lines, chunk) {
  const last = lines.length - 1;
  if (last >= 0 && lines[last] !== undefined && !lines[last].endsWith('\n')) {
    lines[last] += chunk;
  } else {
    lines.push(chunk);
  }
}

function endBlock(lines) {
  const last = lines.length - 1;
  if (last >= 0 && !lines[last].endsWith('\n')) lines.push('\n');
}

function walk(node, lines, includeLinkUrls, depth) {
  // Pathologically nested ADF (pasted nested expands/quotes) must not
  // overflow the stack and take the whole panel down: real documents
  // nest a handful of levels, so anything past 100 is dropped.
  if (!node || typeof node !== 'object' || depth > 100) return;
  if (node.type === 'text') {
    let chunk = node.text || '';
    const link = (Array.isArray(node.marks) ? node.marks : []).find(
      (m) => m && m.type === 'link' && m.attrs && m.attrs.href
    );
    if (includeLinkUrls && link && !chunk.includes(link.attrs.href)) {
      chunk += ' (' + link.attrs.href + ')';
    } else if (!includeLinkUrls && link) {
      const key = browseKey(link.attrs.href);
      if (key && !chunk.includes(key)) chunk += ' ' + key;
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
  // Emoji carry their glyph/shortName in attrs, and media (screenshot)
  // alt text is visible/accessible prose: dropping either loses text
  // the reporter wrote ("payment error screenshot" as alt text).
  if (node.type === 'emoji') {
    const label = node.attrs && (node.attrs.text || node.attrs.shortName);
    if (label) appendChunk(lines, label);
    return;
  }
  if (node.type === 'media' || node.type === 'mediaInline') {
    const alt = node.attrs && node.attrs.alt;
    if (alt) {
      endBlock(lines);
      lines.push(String(alt));
      endBlock(lines);
    }
    return;
  }
  if (
    node.type === 'inlineCard' ||
    node.type === 'blockCard' ||
    node.type === 'embedCard'
  ) {
    const url = node.attrs && node.attrs.url;
    if (includeLinkUrls && url) {
      lines.push(' ' + url + ' ');
    } else if (!includeLinkUrls && url) {
      const key = browseKey(url);
      if (key) lines.push(' ' + key + ' ');
    }
    return;
  }
  if (node.type === 'hardBreak') {
    lines.push('\n');
    return;
  }
  const children = Array.isArray(node.content) ? node.content : [];
  if (node.type === 'paragraph' || node.type === 'heading') {
    children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
    // Mark the end of the block so the next block starts on a new line.
    // Unconditionally (when the last line is unterminated): a paragraph
    // following a codeBlock merges into the code line without growing
    // `lines`, and keying the terminator off growth meant it was never
    // written — every following paragraph then collapsed into that line
    // too ("payment failedlogin brokenoutage now"), destroying the
    // word boundaries keyword matching depends on.
    endBlock(lines);
    return;
  }
  if (
    node.type === 'codeBlock' ||
    node.type === 'taskItem' ||
    node.type === 'decisionItem' ||
    node.type === 'caption'
  ) {
    // These carry text directly (no inner paragraph to terminate them).
    // Without the terminator a caption merged into the next paragraph
    // ("login screenafter caption"), destroying word boundaries.
    children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
    endBlock(lines);
    return;
  }
  if (node.type === 'expand' || node.type === 'nestedExpand') {
    // The visible heading lives in attrs.title, not in a child node:
    // dropping it lost prose like "Outage details" from keyword
    // scanning. Keep it as its own line, then the body.
    const title = node.attrs && node.attrs.title;
    if (title) {
      endBlock(lines);
      lines.push(String(title));
      endBlock(lines);
    }
    children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
    endBlock(lines);
    return;
  }
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
    return;
  }
  if (node.type === 'listItem') {
    lines.push('• ');
    children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
    lines.push('\n');
    return;
  }
  if (node.type === 'tableCell' || node.type === 'tableHeader') {
    children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
    lines.push(' | ');
    return;
  }
  if (node.type === 'tableRow') {
    children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
    lines.push('\n');
    return;
  }
  children.forEach((child) => walk(child, lines, includeLinkUrls, depth + 1));
}

module.exports = { adfToText };
