// Confluence helpers: find Confluence pages linked from a Jira issue and
// fetch their titles, so the triage panel can cite them as background.
//
// No paid LLM anywhere: this only calls the Confluence REST API that the
// app is already allowed to read (scope: read:confluence-content.summary).

// Hard cap: an issue pasting dozens of wiki URLs must not turn one panel
// load into dozens of Confluence API calls. First links win.
const MAX_LINKED_PAGES = 5;

/**
 * Strip sentence punctuation and unmatched closing brackets from the end
 * of a matched URL. Brackets that are balanced inside the URL belong to
 * it: a page titled "Runbook (v2)" has slug Runbook_(v2), and stripping
 * its final ")" broke the link. A markdown wrapper's ")" is unmatched
 * within the match, so it still goes.
 */
function cleanUrl(url) {
  let clean = url;
  while (clean.length > 0) {
    const last = clean[clean.length - 1];
    // Sentence punctuation plus markdown/table wrappers typed around a
    // pasted URL (`url`, **url**, |url|): none can end a Confluence slug.
    if ('.,;:!?`*|'.includes(last)) {
      clean = clean.slice(0, -1);
      continue;
    }
    const opener = { ')': '(', ']': '[', '}': '{' }[last];
    if (!opener) break;
    const opens = clean.split(opener).length - 1;
    const closes = clean.split(last).length - 1;
    if (closes <= opens) break;
    clean = clean.slice(0, -1);
  }
  return clean;
}

/** Extract Confluence page URLs from free text. */
function extractConfluenceUrls(text) {
  if (!text) return [];
  // Cloud pages live under /wiki/spaces|pages|display|x|blog/...;
  // Server/DC page links use /pages/viewpage.action?pageId=...,
  // /display/SPACE/Title and /spaces/SPACE/pages/<id>/... with no
  // /wiki/ segment (often behind a /confluence context path) — they
  // were silently dropped from the panel. Matching any /wiki/ path
  // also extracted Wikipedia and GitHub-wiki links, which the panel
  // then listed under "Linked Confluence pages" — so every branch is
  // restricted to Confluence shapes directly under the host (plus the
  // /confluence context path), and the DC branch additionally requires
  // a Confluence space key (UPPERCASE, or ~user for personal spaces)
  // so a generic /display/ops/... path is not listed as Confluence.
  // A link pasted without a scheme ("demo.atlassian.net/wiki/...") is
  // still a link: the bare-domain branch requires a dotted host so
  // prose paths do not match, and it is normalised to https:// below.
  const matches =
    text.match(
      /(?:https?:\/\/[^\s"'<>]+|(?<![\w@./-])[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/[^\s"'<>]*?)?)(?:\/pages\/viewpage\.action\?[^\s"'<>]+)|(?:https?:\/\/[^\s"'<>\/]+|(?<![\w@./-])[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)(?:\/wiki\/(?:spaces|pages|display|x|blog)\/[^\s"'<>]+|(?:\/confluence)?\/(?:display\/[^\s"'<>\/]+\/[^\s"'<>]+|spaces\/[^\s"'<>\/]+\/pages\/\d+(?:\/[^\s"'<>]*)?))/gi
    ) || [];
  const seen = new Set();
  const urls = [];
  for (const url of matches) {
    // Return the cleaned URL, not the raw match: a markdown link like
    // [runbook](https://…/wiki/…) would otherwise keep its trailing ")".
    const cleaned = cleanUrl(url);
    const clean = /^https?:\/\//i.test(cleaned) ? cleaned : 'https://' + cleaned;
    // DC branch (no /wiki/ prefix): the space key must look like one.
    // The regex is case-insensitive, so this check is what keeps a
    // generic /display/ops/lowercase path out of the panel.
    const dc = clean.match(
      /^https?:\/\/[^/?#]+(?:\/confluence)?\/(?:display|spaces)\/([^/?#]+)\//i
    );
    if (dc && !/^(?:~[a-z0-9_.-]+|[A-Z][A-Z0-9_]*)$/.test(dc[1])) continue;
    // Dedupe by page, not by exact URL: the same runbook linked as
    // /pages/123/Runbook, /pages/123 and viewpage.action?pageId=123 is
    // one page — listing it three times wastes API calls and can let
    // duplicates consume the whole MAX_LINKED_PAGES cap.
    const key = pageKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(clean);
    if (urls.length >= MAX_LINKED_PAGES) break;
  }
  return urls;
}

/**
 * Parse a Confluence page id from a URL.
 * Supports /wiki/spaces/SPACE/pages/<id>/..., blog posts
 * /wiki/spaces/SPACE/blog/<yyyy>/<mm>/<dd>/<id>/..., and
 * /wiki/pages/viewpage.action?pageId=<id>.
 * Returns the id string, or null when the URL has no id.
 */
function parsePageId(url) {
  if (!url) return null;
  const byPath = url.match(/\/pages\/(\d+)(?:\/|$|\?|#)/);
  if (byPath) return byPath[1];
  const byBlogPath = url.match(/\/blog\/\d{4}\/\d{2}\/\d{2}\/(\d+)(?:\/|$|\?|#)/);
  if (byBlogPath) return byBlogPath[1];
  const byQuery = url.match(/[?&]pageId=(\d+)/);
  if (byQuery) return byQuery[1];
  return null;
}

/**
 * Host of a URL (lowercased), or null. Userinfo and the scheme's
 * default port are not part of the host identity: a same-site link
 * written "https://demo.atlassian.net:443/wiki/..." or with userinfo
 * must still count as this site, or its title is never fetched.
 * A non-default port stays (it can be a different site).
 */
function hostOf(url) {
  const match = String(url || '').match(/^(https?):\/\/([^/?#]+)/i);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  let authority = match[2].toLowerCase();
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  const defaultPort = scheme === 'https' ? ':443' : ':80';
  if (authority.endsWith(defaultPort)) {
    authority = authority.slice(0, -defaultPort.length);
  }
  return authority || null;
}

/**
 * Identity of a linked page for deduping: host + page id when the URL
 * carries an id (the same id on another site is a different page),
 * otherwise the URL itself.
 */
function pageKey(url) {
  const pageId = parsePageId(url);
  if (pageId) return (hostOf(url) || '') + '#' + pageId;
  // No id (display form): /wiki/display/SPACE/Title,
  // /confluence/display/SPACE/Title and /display/SPACE/Title on the
  // same host are the same page — dedupe across the prefix forms.
  // Host casing, a trailing slash, the http/https scheme and a
  // share query or fragment are not a different page either: the
  // same runbook pasted those ways listed repeatedly and could
  // consume the whole MAX_LINKED_PAGES cap. (Key only; the returned
  // URL keeps its original form.)
  const parts = String(url).match(/^https?:\/\/[^/?#]+(\/[^?#]*)?/i);
  if (!parts) return String(url);
  const path = (parts[1] || '')
    .replace(/\/(?:wiki|confluence)\/(?=display\/)/i, '/')
    .replace(/\/+$/, '');
  return (hostOf(url) || '') + path;
}

/**
 * Fetch titles for the given Confluence URLs.
 * `fetchPage` is injected: (pageId) => Promise<{ title }> — the resolver
 * passes a real implementation, tests pass a fake. URLs without a parseable
 * id are returned with title 'Linked Confluence page'.
 *
 * `ownHost` is the host of the site the app is installed on. fetchPage
 * can only read that site's Confluence, and page ids are only unique
 * per site: resolving a link to another site (or a Server/DC
 * viewpage.action link) by id would fetch whatever page happens to
 * share that id locally and show its title as if it were the linked
 * page's. Foreign-host links therefore keep the generic title and are
 * never fetched. When ownHost is omitted the caller asserts every URL
 * is local (unit tests); the resolver always passes it.
 */
async function resolveLinkedPages(urls, fetchPage, ownHost) {
  // Dedupe by page and cap again here (defence in depth), then fetch in
  // parallel: at most MAX_LINKED_PAGES calls, order preserved, one
  // failure never breaks the rest — an unreadable page keeps its link
  // with a generic title.
  const seen = new Set();
  const unique = (urls || []).filter((url) => {
    const key = pageKey(url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return Promise.all(
    unique.slice(0, MAX_LINKED_PAGES).map(async (url) => {
      const pageId = parsePageId(url);
      if (!pageId) return { title: 'Linked Confluence page', url };
      // ownHost === undefined: caller asserts local. ownHost === null:
      // resolver could not determine the site host — fetch nothing
      // rather than risk a wrong-site title.
      if (
        ownHost !== undefined &&
        (!ownHost || hostOf(url) !== hostOf('https://' + String(ownHost)))
      ) {
        return { title: 'Linked Confluence page', url };
      }
      try {
        const page = await fetchPage(pageId);
        return { title: page.title || 'Linked Confluence page', url };
      } catch (error) {
        return { title: 'Linked Confluence page', url };
      }
    })
  );
}

module.exports = { extractConfluenceUrls, parsePageId, resolveLinkedPages, hostOf, MAX_LINKED_PAGES };
