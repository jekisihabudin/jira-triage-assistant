// Atlassian Document Format (ADF) -> plain text.
// Jira descriptions come back as ADF JSON; the triage engine needs text.
// Recursive walk: collect every text node, keep paragraph breaks.

/** Convert an ADF document (or null) to plain text. */
function adfToText(adf) {
  if (!adf) return '';
  if (typeof adf === 'string') return adf;
  const lines = [];
  walk(adf, lines);
  return lines
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function walk(node, lines) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'text') {
    const last = lines.length - 1;
    if (last >= 0 && lines[last] !== undefined && !lines[last].endsWith('\n')) {
      lines[last] += node.text || '';
    } else {
      lines.push(node.text || '');
    }
    return;
  }
  if (node.type === 'hardBreak') {
    lines.push('\n');
    return;
  }
  const children = Array.isArray(node.content) ? node.content : [];
  if (node.type === 'paragraph' || node.type === 'heading') {
    const start = lines.length;
    children.forEach((child) => walk(child, lines));
    // Mark the end of the block so the next block starts on a new line.
    if (lines.length > start) lines.push('\n');
    return;
  }
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    children.forEach((child) => walk(child, lines));
    return;
  }
  if (node.type === 'listItem') {
    lines.push('• ');
    children.forEach((child) => walk(child, lines));
    lines.push('\n');
    return;
  }
  if (node.type === 'tableCell' || node.type === 'tableHeader') {
    children.forEach((child) => walk(child, lines));
    lines.push(' | ');
    return;
  }
  if (node.type === 'tableRow') {
    children.forEach((child) => walk(child, lines));
    lines.push('\n');
    return;
  }
  children.forEach((child) => walk(child, lines));
}

module.exports = { adfToText };
