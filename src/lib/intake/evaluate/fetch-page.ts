/**
 * Page fetch cascade for the evaluator, ported from scripts/lib/fetcher.py
 * (`fetch_page_with_fallback`, `fetch_page`, `_probe_url`): Jina Reader markdown, Jina Reader
 * HTML, then a direct fetch. The fourth stage of the Python code (Claude from its own knowledge,
 * no tool) lives in evaluateService, not here. Every request goes through `safeFetch`, and an
 * unsafe URL is refused before it is sent to Jina.
 */
import { getText, hasMeaningfulContent, jinaMarkdownToHtml, parseHtml } from "./html";
import { assertPublicUrl, safeFetch } from "./safe-fetch";

export interface FetchedPage {
  html: string;
  /** bs4 `get_text()` of the page. */
  text: string;
  finalUrl: string;
  source: "jina" | "direct";
}

export interface FetchPageDeps {
  fetchImpl?: typeof fetch;
  lookup?: (host: string) => Promise<string[]>;
}

const JINA = "https://r.jina.ai/";
const BOT_HEADERS = { "User-Agent": "Mozilla/5.0 (compatible; awesome-alt-clouds-bot/1.0)" };
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const BROWSER_HEADERS = {
  "User-Agent": BROWSER_UA,
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Upgrade-Insecure-Requests": "1",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Cache-Control": "max-age=0",
};
const DIRECT_ATTEMPTS = 3; // the first try plus two retries, as in Python

function page(html: string, finalUrl: string, source: FetchedPage["source"]): FetchedPage {
  return { html, text: getText(parseHtml(html)), finalUrl, source };
}

async function viaJina(
  url: string,
  headers: Record<string, string>,
  minLength: number,
  toHtml: (body: string) => string,
  deps: FetchPageDeps
): Promise<FetchedPage | null> {
  try {
    const res = await safeFetch(`${JINA}${url}`, { headers, ...deps });
    if (res.status >= 400 || res.body.length <= minLength) return null;
    const html = toHtml(res.body);
    return hasMeaningfulContent(html) ? page(html, url, "jina") : null;
  } catch {
    return null;
  }
}

/** A direct fetch with retries (Python `fetch_page`); null when every attempt fails. */
export async function fetchDirectPage(
  url: string,
  deps: FetchPageDeps
): Promise<FetchedPage | null> {
  for (let attempt = 0; attempt < DIRECT_ATTEMPTS; attempt++) {
    try {
      const res = await safeFetch(url, { headers: BROWSER_HEADERS, ...deps });
      if (res.status >= 400) continue; // 403 (likely Cloudflare) and friends: retry
      const lower = res.body.toLowerCase();
      if (lower.includes("cloudflare") && lower.includes("challenge")) continue;
      return page(res.body, res.url, "direct");
    } catch {
      continue; // timeout or network error; an unsafe URL was already refused up front
    }
  }
  return null;
}

/** The page, or null when every stage fails (the caller then asks Claude from its knowledge). */
export async function fetchPageWithFallback(
  url: string,
  deps: FetchPageDeps = {}
): Promise<FetchedPage | null> {
  try {
    await assertPublicUrl(url, deps.lookup);
  } catch {
    return null; // refuse BEFORE the URL reaches a third party
  }
  const markdown = await viaJina(
    url,
    { ...BOT_HEADERS, Accept: "text/plain" },
    200,
    jinaMarkdownToHtml,
    deps
  );
  if (markdown) return markdown;
  const html = await viaJina(
    url,
    {
      ...BOT_HEADERS,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "X-Return-Format": "html",
    },
    100,
    (body) => body,
    deps
  );
  if (html) return html;
  return fetchDirectPage(url, deps);
}

/** A page for a candidate URL (pricing, signup, status): 200 with real content, else null. */
export async function probeUrl(url: string, deps: FetchPageDeps = {}): Promise<FetchedPage | null> {
  try {
    const res = await safeFetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      timeoutMs: 10_000,
      ...deps,
    });
    if (res.status !== 200 || res.body.length <= 200) return null;
    return page(res.body, res.url, "direct");
  } catch {
    return null;
  }
}
