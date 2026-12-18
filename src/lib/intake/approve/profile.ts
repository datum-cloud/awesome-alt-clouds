/**
 * Draft profile for a newly approved cloud, ported from scripts/generate_cloud_profile.py
 * (`build_profile`, prompt and MDX parsing) and scripts/lib/profiles_repo.py
 * (`upsert_profile_stmts(overwrite=False)`). Runs inside the approve request, so it is bounded
 * by `timeoutMs`; on timeout or any error it answers null and the cloud is approved without
 * a profile (a maintainer or backfill_profiles.py can add one later).
 */
import { parse as parseYaml } from "yaml";
import { fetchPageWithFallback, type FetchedPage } from "../evaluate/fetch-page";
import {
  callClaude as defaultCallClaude,
  type ClaudeRequest,
  type ClaudeResult,
} from "../evaluate/llm";
import type { Guard, Stmt } from "../repo";
import { cleanProfileList, cleanProfileText } from "./profile-text";

export const PROFILE_MODEL = "claude-sonnet-5";
export const PROFILE_MAX_TOKENS = 2048;
export const DEFAULT_PROFILE_TIMEOUT_MS = 35_000;

/** The profile budget: INTAKE_PROFILE_TIMEOUT_SECONDS (whole seconds) or 35 s. */
export function profileTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number((env.INTAKE_PROFILE_TIMEOUT_SECONDS ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n * 1000 : DEFAULT_PROFILE_TIMEOUT_MS;
}
export const PRICING_MODELS = [
  "hourly",
  "monthly",
  "usage-based",
  "subscription",
  "mixed",
] as const;

export interface ProfileUpdate {
  date: string;
  kind: string;
  title: string;
  body: string;
  url?: string;
}

export interface ProfileRow {
  status: "draft" | "reviewed";
  tagline: string | null;
  headquarters: string | null;
  foundedYear: number | null;
  pricingModel: string | null;
  openSource: boolean | null;
  logo: string | null;
  regions: string[];
  services: string[];
  socials: Record<string, string>;
  bodyMd: string;
  updates: ProfileUpdate[];
}

export interface ServiceInput {
  name: string;
  url: string;
  score: number;
  category: string;
  description: string;
}

export const PROFILE_SYSTEM_PROMPT =
  "You are a technical writer creating cloud provider profiles for alt-cloud.org — " +
  "a curated directory of alternative cloud providers that compete with AWS, GCP, and Azure.\n\n" +
  "You write clear, accurate, developer-focused profiles. You cite concrete pricing numbers " +
  "and region lists when you find them. You do not invent facts. If you cannot find specific " +
  "data (e.g. exact founding year), omit that field rather than guessing.\n\n" +
  "Your output is a YAML frontmatter block followed by Markdown body sections.";

const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");

export function buildProfilePrompt(
  name: string,
  url: string,
  score: number,
  categories: string[],
  description: string,
  pageText: string
): string {
  const hasContent = Array.from(pageText.trim()).length > 200;
  const contentBlock = hasContent
    ? `\n\nPage content (first 12000 chars):\n${cut(pageText, 12000)}`
    : "";
  const criteriaNote =
    score === 3
      ? "This provider meets all 3 inclusion criteria (transparent pricing, self-service signup, public SLA/status page)."
      : "This provider meets 2 of 3 inclusion criteria (transparent pricing, self-service signup, public SLA/status page).";
  return `Generate a cloud provider profile for the alt-cloud.org directory.

Provider: ${name}
URL: ${url}
Categories: ${categories.join(", ")}
One-line description: ${description}
Inclusion score: ${score}/3. ${criteriaNote}${contentBlock}

---

OUTPUT FORMAT — return ONLY valid YAML frontmatter + Markdown, nothing else:

---
tagline: "<one sentence that captures the provider's core value proposition, ≤ 120 chars>"
headquarters: "<City, State/Country>" # omit if unknown
foundedYear: <YYYY> # omit if unknown
pricingModel: <hourly|monthly|usage-based|subscription|mixed>
openSource: <true|false> # omit if unknown
regions:
  - "<Region name>" # list all data center regions you found; omit section if none found
services:
  - "<Service name>" # list 4–10 key product offerings; omit section if none found
socials:
  website: "${url}"
  x: "<https://twitter.com/handle>" # omit if not found
  linkedin: "<https://linkedin.com/company/...>" # omit if not found
  github: "<https://github.com/org>" # omit if not found
---

## What makes ${name} different

[2–3 paragraphs on the provider's core differentiator vs hyperscalers. Be specific. Mention architecture or design decisions if notable.]

## Pricing model

[Specific pricing tiers with actual numbers if found. If no numbers available, describe the model qualitatively. End with what makes it stand out vs typical cloud pricing.]

## When it fits

[3–5 bullet points describing ideal use cases for this provider.]

## When it doesn't

[1–2 sentences or bullet points on workload types that are a poor fit.]

## Inclusion criteria

[State which of the 3 criteria (transparent pricing / self-service signup / public SLA or status page) this provider meets. Link to specific pages found.]

RULES:
- Omit any frontmatter field you cannot fill with real data (do not guess or invent).
- Do not add an "## Open source" section unless openSource is true.
- Keep the body under 600 words total.
- Do not wrap the output in additional code fences — return the raw MDX starting with ---.
`;
}

function stripOuterCodeFences(text: string): string {
  if (!text.startsWith("```")) return text;
  const body = text.split("\n").slice(1);
  if (body.length && body[body.length - 1].trim() === "```") body.pop();
  return body.join("\n");
}

const FRONTMATTER = /^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$(?![\s\S]))([\s\S]*)$/m;

const str = (v: unknown): string | null =>
  v === null || v === undefined || v === "" ? null : String(v);

/** Parse generated MDX into a draft row. Throws when there is no usable frontmatter. */
export function profileRowFromMdx(mdx: string): ProfileRow {
  const m = FRONTMATTER.exec(mdx);
  if (!m || m.index !== 0) throw new Error("profile has no YAML frontmatter");
  const fm = (parseYaml(m[1]) ?? {}) as Record<string, unknown>;
  if (typeof fm !== "object" || Array.isArray(fm)) throw new Error("frontmatter must be a mapping");
  const bodyTrimmed = m[2].replace(/^\n+|\n+$/g, "");
  const founded = fm.foundedYear;
  const pricing = str(fm.pricingModel);
  const socials =
    fm.socials && typeof fm.socials === "object" && !Array.isArray(fm.socials)
      ? Object.fromEntries(
          Object.entries(fm.socials)
            .map(([k, v]) => [k, cleanProfileText(v)] as const)
            .filter((entry): entry is readonly [string, string] => entry[1] !== null)
        )
      : {};
  const updates = Array.isArray(fm.updates)
    ? (fm.updates as Record<string, unknown>[]).map((u) => {
        const out: ProfileUpdate = {
          date: String(u.date instanceof Date ? u.date.toISOString().slice(0, 10) : u.date),
          kind: cleanProfileText(u.kind) ?? "",
          title: cleanProfileText(u.title) ?? "",
          body: cleanProfileText(u.body) ?? "",
        };
        if (u.url) out.url = cleanProfileText(u.url) ?? "";
        return out;
      })
    : [];
  return {
    status: "draft",
    tagline: cleanProfileText(fm.tagline),
    headquarters: cleanProfileText(fm.headquarters),
    foundedYear:
      founded === null || founded === undefined || !Number.isInteger(Number(founded))
        ? null
        : Number(founded),
    pricingModel:
      pricing && (PRICING_MODELS as readonly string[]).includes(pricing) ? pricing : null,
    openSource: typeof fm.openSource === "boolean" ? fm.openSource : null,
    logo: str(fm.logo),
    regions: cleanProfileList(fm.regions),
    services: cleanProfileList(fm.services),
    socials,
    bodyMd: bodyTrimmed ? `${bodyTrimmed}\n` : "",
    updates,
  };
}

export interface BuildProfileOptions {
  timeoutMs?: number;
  fetchPage?: (url: string) => Promise<FetchedPage | null>;
  callClaude?: (req: ClaudeRequest) => Promise<ClaudeResult>;
}

/** A draft profile for `service`, or null on timeout or any error. Never throws. */
export async function buildProfile(
  service: ServiceInput,
  opts: BuildProfileOptions = {}
): Promise<ProfileRow | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, opts.timeoutMs ?? profileTimeoutMs());
  });
  const work = (async () => {
    const page = await (opts.fetchPage ?? ((u: string) => fetchPageWithFallback(u)))(service.url);
    const prompt = buildProfilePrompt(
      service.name,
      service.url,
      service.score,
      service.category ? [service.category] : [],
      service.description,
      page?.text ?? ""
    );
    const call = opts.callClaude ?? ((req: ClaudeRequest) => defaultCallClaude(req));
    const { text } = await call({
      model: PROFILE_MODEL,
      system: PROFILE_SYSTEM_PROMPT,
      prompt,
      maxTokens: PROFILE_MAX_TOKENS,
      // A fixed-format summary: thinking adds cost and eats the 2048-token budget. Mirrors
      // scripts/generate_cloud_profile.py. Re-check when PROFILE_MODEL changes (Sonnet 5.5 and
      // Opus 5.5 reject "disabled").
      thinking: "disabled",
      signal: controller.signal,
    });
    return profileRowFromMdx(stripOuterCodeFences(text.trim()));
  })().catch((e: unknown) => {
    console.warn(
      `profile generation failed for ${service.name}:`,
      e instanceof Error ? e.message : "unknown error"
    );
    return null;
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const ALWAYS: Guard = { sql: "? IS NOT NULL", args: ["always"] };

/**
 * Insert a draft profile for the cloud with `cloudUrl` (resolved inside the batch, so it can
 * follow the cloud's own insert). An existing profile, and its updates, are never touched.
 */
export function upsertDraftProfileStmts(
  profile: ProfileRow,
  cloudUrl: string,
  guard: Guard = ALWAYS
): Stmt[] {
  if (
    profile.pricingModel !== null &&
    !(PRICING_MODELS as readonly string[]).includes(profile.pricingModel)
  )
    throw new Error(`unknown pricing model '${profile.pricingModel}'`);
  const ref = "(SELECT id FROM clouds WHERE url = ?)";
  // Updates first: they are only written while the cloud has no profile yet.
  const updates: Stmt[] = profile.updates.map((u) => ({
    sql:
      "INSERT INTO profile_updates (cloud_id, date, kind, title, body, url)" +
      ` SELECT ${ref}, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE cloud_id = ${ref}) AND ${guard.sql}`,
    args: [cloudUrl, u.date, u.kind, u.title, u.body, u.url ?? null, cloudUrl, ...guard.args],
  }));
  const insert: Stmt = {
    sql:
      "INSERT INTO profiles (cloud_id, status, tagline, headquarters, founded_year, pricing_model, open_source, logo, regions, services, socials, body_md)" +
      ` SELECT ${ref}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql} ON CONFLICT(cloud_id) DO NOTHING`,
    args: [
      cloudUrl,
      "draft",
      profile.tagline,
      profile.headquarters,
      profile.foundedYear,
      profile.pricingModel,
      profile.openSource === null ? null : profile.openSource ? 1 : 0,
      profile.logo,
      JSON.stringify(profile.regions),
      JSON.stringify(profile.services),
      JSON.stringify(profile.socials),
      profile.bodyMd,
      ...guard.args,
    ],
  };
  return [...updates, insert];
}
