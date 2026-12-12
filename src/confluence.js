// Confluence helpers: find Confluence pages linked from a Jira issue and
// fetch their titles, so the triage panel can cite them as background.
//
// No paid LLM anywhere: this only calls the Confluence REST API that the
// app is already allowed to read (scope: read:confluence-content.summary).

/** Extract Confluence page URLs from free text. */
function extractConfluenceUrls(text) {
  if (!text) return [];
  const matches = text.match(/https?:\/\/[^\s"'<>]+\/wiki\/[^\s"'<>]+/gi) || [];
  const seen = new Set();
  return matches.filter((url) => {
    const clean = url.replace(/[.,;:!?)]+$/, '');
    if (seen.has(clean)) return false;
    seen.add(clean);
    return true;
  });
}

/**
 * Parse a Confluence page id from a URL.
 * Supports /wiki/spaces/SPACE/pages/<id>/... and /wiki/pages/viewpage.action?pageId=<id>.
 * Returns the id string, or null when the URL has no id.
 */
function parsePageId(url) {
  if (!url) return null;
  const byPath = url.match(/\/pages\/(\d+)(?:\/|$|\?|#)/);
  if (byPath) return byPath[1];
  const byQuery = url.match(/[?&]pageId=(\d+)/);
  if (byQuery) return byQuery[1];
  return null;
}

/**
 * Fetch titles for the given Confluence URLs.
 * `fetchPage` is injected: (pageId) => Promise<{ title }> — the resolver
 * passes a real implementation, tests pass a fake. URLs without a parseable
 * id are returned with title 'Linked Confluence page'.
 */
async function resolveLinkedPages(urls, fetchPage) {
  const pages = [];
  for (const url of urls) {
    const pageId = parsePageId(url);
    if (!pageId) {
      pages.push({ title: 'Linked Confluence page', url });
      continue;
    }
    try {
      const page = await fetchPage(pageId);
      pages.push({ title: page.title || 'Linked Confluence page', url });
    } catch (error) {
      // A page we cannot read must not break triage: keep the link.
      pages.push({ title: 'Linked Confluence page', url });
    }
  }
  return pages;
}

module.exports = { extractConfluenceUrls, parsePageId, resolveLinkedPages };
