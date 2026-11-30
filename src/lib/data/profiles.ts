/**
 * Cloud profiles (the old `src/content/clouds/*.mdx` collection) read from the
 * `profiles` / `profile_updates` tables. One cached query for every profile plus
 * one for every update; per-slug lookups are served from that cached set.
 */
import type { Client } from "@libsql/client";
import { Marked } from "marked";
import { getDb } from "../db";
import { sitePreview } from "../site";
import { CACHE_TTL_MS, cached } from "./cache";

export type ProfileStatus = "draft" | "reviewed";
export type PricingModel = "hourly" | "monthly" | "usage-based" | "subscription" | "mixed";

export interface CloudUpdate {
  date: Date;
  kind: string;
  title: string;
  body: string;
  url?: string;
}

export interface ProfileSocials {
  x?: string;
  linkedin?: string;
  github?: string;
  website?: string;
}

/** Same fields as the retired `clouds` content-collection frontmatter. */
export interface ProfileData {
  status: ProfileStatus;
  tagline?: string;
  headquarters?: string;
  foundedYear?: number;
  regions?: string[];
  services?: string[];
  openSource?: boolean;
  pricingModel?: PricingModel;
  socials?: ProfileSocials;
  logo?: string;
  /** Hand-curated "Provider updates". Newest first. */
  updates?: CloudUpdate[];
}

export interface CloudProfile {
  /** Cloud slug. */
  id: string;
  data: ProfileData;
  bodyHtml: string;
}

function str(value: unknown): string | undefined {
  return value === null || value === undefined || value === "" ? undefined : String(value);
}

function jsonArray(value: unknown): string[] | undefined {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) && parsed.length > 0 ? parsed.map(String) : undefined;
  } catch {
    return undefined;
  }
}

function jsonSocials(value: unknown): ProfileSocials | undefined {
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const socials: ProfileSocials = {};
    for (const key of ["x", "linkedin", "github", "website"] as const) {
      // Rendered as hrefs in DetailSidebar: keep absolute http(s) URLs only.
      const v = safeHttpUrl(parsed[key]);
      if (v) socials[key] = v;
    }
    return Object.keys(socials).length > 0 ? socials : undefined;
  } catch {
    return undefined;
  }
}

const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** An HTML character reference: numeric (`&#9`, `&#x6a;`, semicolon optional) or named (`&Tab;`). */
const CHAR_REF = /&(#|[a-z][a-z0-9]*;)/i;
/** ASCII control characters and whitespace (browsers strip them inside a scheme). */
const CONTROL_OR_SPACE = /[\s\p{Cc}]/u;

/**
 * Deny-by-default check for a markdown link/image target. Safe only if it is
 * (a) relative (`/`, `./`, `../`, `#`, `?`, or a path with no `:` before the first
 * `/`, `?` or `#`) with no HTML character reference, or (b) an absolute URL that
 * `new URL()` parses as http:, https: or mailto:, spelled plainly (no character
 * reference anywhere, no control/whitespace characters before the scheme's `:`).
 * Never throws: anything unexpected is unsafe.
 */
export function isSafeMarkdownUrl(href: string): boolean {
  try {
    if (typeof href !== "string" || CHAR_REF.test(href)) return false;

    const firstDelimiter = href.search(/[/?#]/);
    const colon = href.indexOf(":");
    const beforeDelimiter = firstDelimiter === -1 ? href : href.slice(0, firstDelimiter);
    if (!beforeDelimiter.includes(":")) return true; // relative

    const scheme = href.slice(0, colon + 1);
    if (CONTROL_OR_SPACE.test(scheme)) return false;
    const { protocol } = new URL(href);
    return SAFE_SCHEMES.has(protocol) && scheme.toLowerCase() === protocol;
  } catch {
    return false;
  }
}

/** Keep a provider-update link only if it is an absolute http(s) URL. */
export function safeHttpUrl(value: unknown): string | undefined {
  const raw = str(value);
  if (!raw) return undefined;
  try {
    const { protocol } = new URL(raw);
    return protocol === "http:" || protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Markdown → HTML for profile bodies, which are fed to `set:html`. Bodies can be
 * LLM-drafted from third-party pages, so raw HTML is escaped (shown as text) and
 * link/image targets other than relative, #, http, https or mailto are dropped.
 */
const markdown = new Marked({
  gfm: true,
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    link({ href, tokens }) {
      if (isSafeMarkdownUrl(href)) return false;
      return this.parser.parseInline(tokens);
    },
    image({ href, text }) {
      if (isSafeMarkdownUrl(href)) return false;
      return escapeHtml(text);
    },
  },
});

export function renderProfileMarkdown(md: string): string {
  try {
    return markdown.parse(md, { async: false });
  } catch (err) {
    // One bad body must not take down every profile page (loadProfiles renders them all).
    console.error("[profiles] markdown render failed, falling back to escaped text:", err);
    return `<p>${escapeHtml(md)}</p>\n`;
  }
}

/** Drop undefined keys so a profile reads like frontmatter with omitted fields. */
function compact<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

export async function loadProfiles(db: Client): Promise<CloudProfile[]> {
  const [profileRows, updateRows] = await Promise.all([
    db.execute(
      `SELECT c.slug, p.status, p.tagline, p.headquarters, p.founded_year, p.pricing_model,
              p.open_source, p.logo, p.regions, p.services, p.socials, p.body_md
         FROM profiles p JOIN clouds c ON c.id = p.cloud_id
        ORDER BY c.slug`
    ),
    db.execute(
      `SELECT c.slug, u.date, u.kind, u.title, u.body, u.url
         FROM profile_updates u JOIN clouds c ON c.id = u.cloud_id
        ORDER BY u.date DESC, u.id DESC`
    ),
  ]);

  const updatesBySlug = new Map<string, CloudUpdate[]>();
  for (const row of updateRows.rows) {
    const slug = String(row.slug);
    const update: CloudUpdate = compact({
      date: new Date(String(row.date)),
      kind: String(row.kind),
      title: String(row.title),
      body: String(row.body),
      url: safeHttpUrl(row.url),
    });
    const list = updatesBySlug.get(slug);
    if (list) list.push(update);
    else updatesBySlug.set(slug, [update]);
  }

  return profileRows.rows.map((row) => {
    const slug = String(row.slug);
    const founded = row.founded_year;
    const openSource = row.open_source;
    const data: ProfileData = compact({
      status: (String(row.status) === "reviewed" ? "reviewed" : "draft") as ProfileStatus,
      tagline: str(row.tagline),
      headquarters: str(row.headquarters),
      foundedYear: founded === null || founded === undefined ? undefined : Number(founded),
      regions: jsonArray(row.regions),
      services: jsonArray(row.services),
      openSource:
        openSource === null || openSource === undefined ? undefined : Number(openSource) === 1,
      pricingModel: str(row.pricing_model) as PricingModel | undefined,
      socials: jsonSocials(row.socials),
      logo: str(row.logo),
      updates: updatesBySlug.get(slug),
    });
    const bodyHtml = renderProfileMarkdown(String(row.body_md ?? ""));
    return { id: slug, data, bodyHtml };
  });
}

/** Every profile (draft and reviewed), cached. */
export function getProfiles(): Promise<CloudProfile[]> {
  return cached("profiles", CACHE_TTL_MS, async () => loadProfiles(await getDb()));
}

export async function getProfile(slug: string): Promise<CloudProfile | undefined> {
  return (await getProfiles()).find((p) => p.id === slug);
}

/**
 * Whether a profile page is served and linked in the current deploy.
 * Production (preview: false): reviewed only. Preview (preview: true): reviewed + draft.
 */
export function isProfilePublished(profile: CloudProfile, preview = sitePreview): boolean {
  return profile.data.status === "reviewed" || preview;
}

export async function getPublishableProfiles(preview = sitePreview): Promise<CloudProfile[]> {
  return (await getProfiles()).filter((p) => isProfilePublished(p, preview));
}
