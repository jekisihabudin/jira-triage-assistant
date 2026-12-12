// Confluence helpers: find Confluence pages linked from a Jira issue and
// fetch their titles, so the triage panel can cite them as background.
//
// No paid LLM anywhere: this only calls the Confluence REST API that the
// app is already allowed to read (scope: read:confluence-content.summary).

// Hard cap: an issue pasting dozens of wiki URLs must not turn one panel
// load into dozens of Confluence API calls. First links win.
const MAX_LINKED_PAGES = 5;

/** Extract Confluence page URLs from free text. */
function extractConfluenceUrls(text) {
  if (!text) return [];
  // Cloud pages live under /wiki/...; Server/DC page links use
  // /pages/viewpage.action?pageId=... with no /wiki/ segment (parsePageId
  // already understands that form, so extraction must not filter it out).
  const matches =
    text.match(
      /https?:\/\/[^\s"'<>]+(?:\/wiki\/[^\s"'<>]+|\/pages\/viewpage\.action\?[^\s"'<>]+)/gi
    ) || [];
  const seen = new Set();
  const urls = [];
  for (const url of matches) {
    // Return the cleaned URL, not the raw match: a markdown link like
    // [runbook](https://…/wiki/…) would otherwise keep its trailing ")".
    const clean = url.replace(/[.,;:!?)\]}]+$/, '');
    if (seen.has(clean)) continue;
    seen.add(clean);
    urls.push(clean);
    if (urls.length >= MAX_LINKED_PAGES) break;
  }
  return urls;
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
  // Cap again here (defence in depth) and fetch in parallel: at most
  // MAX_LINKED_PAGES calls, order preserved, one failure never breaks
  // the rest — an unreadable page keeps its link with a generic title.
  return Promise.all(
    (urls || []).slice(0, MAX_LINKED_PAGES).map(async (url) => {
      const pageId = parsePageId(url);
      if (!pageId) return { title: 'Linked Confluence page', url };
      try {
        const page = await fetchPage(pageId);
        return { title: page.title || 'Linked Confluence page', url };
      } catch (error) {
        return { title: 'Linked Confluence page', url };
      }
    })
  );
}

module.exports = { extractConfluenceUrls, parsePageId, resolveLinkedPages, MAX_LINKED_PAGES };
