/**
 * The three criteria checks and the company-name guess, ported from
 * scripts/evaluate_submission.py (`check_pricing_page`, `check_self_service`,
 * `check_production_indicators`, `extract_company_name`). Replayed against results recorded
 * from the Python code (tests/fixtures/eval, scripts/record_eval_fixtures.py).
 */
import type { Criterion } from "../criteria";
import { fetchDirectPage, probeUrl, type FetchedPage, type FetchPageDeps } from "./fetch-page";
import { findLinks, getText, parseHtml } from "./html";
import { safeFetch } from "./safe-fetch";

/** Python `urllib.parse.urljoin` for the cases that matter: absolute hrefs are returned untouched. */
function urljoin(base: string, href: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

/**
 * Host + path of an http(s) link, lowercased; "" for anything else. The query string and fragment
 * are left out: tracking pixels carry words like `tw_iframe_status` there. Mirrors `_link_target`.
 */
function linkTarget(baseUrl: string, href: string): string {
  try {
    const u = new URL(urljoin(baseUrl, href));
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return (u.host + u.pathname).toLowerCase();
  } catch {
    return "";
  }
}

function findLinkMatching(html: string, baseUrl: string, patterns: string[]): string | null {
  const links = findLinks(parseHtml(html));
  for (const pattern of patterns) {
    for (const link of links) {
      if (
        linkTarget(baseUrl, link.href).includes(pattern) ||
        link.text.toLowerCase().includes(pattern)
      ) {
        return urljoin(baseUrl, link.href);
      }
    }
  }
  return null;
}

const PRICE_INDICATORS = [
  "$",
  "€",
  "£",
  "/month",
  "/mo",
  "/year",
  "/yr",
  "/hr",
  "per hour",
  "per month",
  "per year",
  "free tier",
  "free plan",
  "pay as you go",
  "pay-as-you-go",
  "usage-based",
];

function hasPricingIndicators(html: string): boolean {
  const text = getText(parseHtml(html)).toLowerCase();
  return PRICE_INDICATORS.some((p) => text.includes(p));
}

/** Python `netloc.replace('www.', '')`. */
export function bareDomain(url: string): string {
  try {
    return new URL(url).host.replaceAll("www.", "");
  } catch {
    return "";
  }
}

function origin(url: string): string {
  const u = new URL(url);
  return `${u.protocol}//${u.host}`;
}

export async function checkPricing(
  page: FetchedPage,
  deps: FetchPageDeps = {}
): Promise<Criterion> {
  const result: Criterion = {
    name: "Transparent Public Pricing",
    passed: false,
    evidence: "No pricing page found",
  };
  const baseUrl = page.finalUrl;
  const pricingUrl = findLinkMatching(page.html, baseUrl, [
    "pricing",
    "price",
    "plans",
    "cost",
    "rates",
  ]);
  if (pricingUrl) {
    const pricingPage = await fetchDirectPage(pricingUrl, deps);
    if (pricingPage && hasPricingIndicators(pricingPage.html)) {
      return { ...result, passed: true, evidence: `Pricing page found at ${pricingPage.finalUrl}` };
    }
    if (pricingPage) result.evidence = "Pricing page exists but no clear pricing found";
  }
  if (hasPricingIndicators(page.html)) {
    return { ...result, passed: true, evidence: "Pricing information found on homepage" };
  }
  const base = origin(baseUrl);
  for (const path of ["/pricing", "/plans", "/price", "/#pricing", "/#plans"]) {
    const probe = await probeUrl(base + path, deps);
    if (probe && hasPricingIndicators(probe.html)) {
      return { ...result, passed: true, evidence: `Pricing page found at ${probe.finalUrl}` };
    }
  }
  return result;
}

const SIGNUP_PATTERNS = [
  "signup",
  "sign-up",
  "sign up",
  "register",
  "get started",
  "start free",
  "try free",
  "try for free",
  "create account",
  "start building",
  "get started free",
  "free trial",
  "start trial",
  "sign in",
  "log in",
  "login",
  "signin",
];

function hasSignupIndicators(html: string): boolean {
  const root = parseHtml(html);
  for (const el of root.querySelectorAll("a, button")) {
    const text = getText(el as typeof root)
      .toLowerCase()
      .trim();
    const href = (el.getAttribute("href") ?? "").toLowerCase();
    if (SIGNUP_PATTERNS.some((p) => text.includes(p) || href.includes(p))) return true;
  }
  for (const form of root.querySelectorAll("form")) {
    const formText = getText(form as typeof root).toLowerCase();
    if (["email", "sign up", "register", "password"].some((p) => formText.includes(p))) return true;
  }
  const text = getText(root).toLowerCase();
  return ["sign up", "create account", "start free trial", "get started free", "try for free"].some(
    (s) => text.includes(s)
  );
}

export async function checkSelfService(
  page: FetchedPage,
  deps: FetchPageDeps = {}
): Promise<Criterion> {
  const result: Criterion = {
    name: "Usage-based Self-Service",
    passed: false,
    evidence: "No self-service signup found",
  };
  if (hasSignupIndicators(page.html)) {
    return { ...result, passed: true, evidence: "Self-service signup available" };
  }
  const base = origin(page.finalUrl);
  for (const path of ["/signup", "/sign-up", "/register", "/login", "/signin"]) {
    const probe = await probeUrl(base + path, deps);
    if (probe) {
      return { ...result, passed: true, evidence: `Signup page found at ${probe.finalUrl}` };
    }
  }
  return result;
}

/** The "Production Indicators" criterion: a status page link, an SLA mention, or a status host. */
export async function checkSla(page: FetchedPage, deps: FetchPageDeps = {}): Promise<Criterion> {
  const result: Criterion = {
    name: "Production Indicators",
    passed: false,
    evidence: "No SLA or status page found",
  };
  const baseUrl = page.finalUrl;
  const statusUrl = findLinkMatching(page.html, baseUrl, ["status", "uptime", "system status"]);
  if (statusUrl) return { ...result, passed: true, evidence: `Status page found: ${statusUrl}` };

  const text = getText(parseHtml(page.html)).toLowerCase();
  // "sla" only as a word: "translate", "islands", "Slack" are not an SLA.
  if (
    /\bsla\b/.test(text) ||
    ["service level", "99.9%", "99.99%", "uptime guarantee"].some((p) => text.includes(p))
  ) {
    return { ...result, passed: true, evidence: "SLA mentioned on website" };
  }

  const domain = bareDomain(baseUrl);
  const candidates = [
    `https://status.${domain}`,
    `https://${domain}/status`,
    `https://${domain.split(".")[0]}.statuspage.io`,
  ];
  for (const candidate of candidates) {
    try {
      const res = await safeFetch(candidate, { method: "HEAD", timeoutMs: 5000, ...deps });
      if (res.status === 200) {
        return { ...result, passed: true, evidence: `Status page found: ${candidate}` };
      }
    } catch {
      continue;
    }
  }
  return result;
}

/** Python `str.title()`: a letter after a non-letter is capitalised, the rest lower-cased. */
function pyTitle(s: string): string {
  let prevLetter = false;
  let out = "";
  for (const ch of s) {
    const letter = ch.toLowerCase() !== ch.toUpperCase();
    out += letter ? (prevLetter ? ch.toLowerCase() : ch.toUpperCase()) : ch;
    prevLetter = letter;
  }
  return out;
}

export function extractCompanyName(url: string, page: FetchedPage | null): string {
  if (page) {
    const title = parseHtml(page.html).querySelector("title");
    if (title) {
      const name = title.text.split("|")[0].split("-")[0].trim();
      if (name && name.length < 50) return name;
    }
  }
  return pyTitle(bareDomain(url).split(".")[0]);
}
