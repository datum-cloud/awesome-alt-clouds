/**
 * Evaluate a service against the three criteria, ported from scripts/evaluate_submission.py
 * (`generate_metadata_with_claude`, `evaluate_with_claude`, `evaluate_service`). Claude only: the
 * Qwen provider is not ported. The prompts are byte-identical to the Python ones (asserted
 * against tests/fixtures/eval/golden/llm.json, recorded from the Python code).
 */
import type { Criterion } from "../criteria";
import { classificationPromptBlock, normalizeClassification } from "./classify";
import { fetchPageWithFallback, type FetchPageDeps } from "./fetch-page";
import {
  bareDomain,
  checkPricing,
  checkSelfService,
  checkSla,
  extractCompanyName,
} from "./heuristics";
import {
  callClaude as defaultCallClaude,
  extractJson,
  extractJsonObject,
  type ClaudeRequest,
  type ClaudeResult,
} from "./llm";
import { assertPublicUrl } from "./safe-fetch";

export const CLAUDE_MODEL = "claude-haiku-4-5-20251001";
const MAX_PAGE_CONTENT = 20000;
const PROMPT_CONTENT = 15000;
const MAX_DESCRIPTION = 200;

export interface Metadata {
  name: string;
  description: string;
  category: string;
  tags: string[];
}

export interface ServiceResult {
  url: string;
  companyName: string;
  score: number;
  criteria: Criterion[];
  fetchFailed: boolean;
  fetchMethod: "jina" | "direct" | "claude" | null;
  needsManualReview?: boolean;
  aiMetadata?: Metadata | null;
  recommendation?: string;
  pageContent: string;
}

export interface FallbackResult {
  criteria: Criterion[];
  score: number;
  name: string;
  description: string;
  category: string;
  tags: string[];
  recommendation: string;
  fetchMethod: "claude";
}

export interface EvaluateDeps extends FetchPageDeps {
  callClaude?: (req: ClaudeRequest) => Promise<ClaudeResult>;
}

/** Python slices strings by code point; so does this. */
function cut(s: string, n: number): string {
  const points = Array.from(s);
  return points.length > n ? points.slice(0, n).join("") : s;
}

function truncateDescription(data: Record<string, unknown>): void {
  const d = data.description;
  if (typeof d !== "string") return;
  const points = Array.from(d);
  if (points.length > MAX_DESCRIPTION)
    data.description = `${points.slice(0, MAX_DESCRIPTION - 3).join("")}...`;
}

const METADATA_FORMAT =
  '{"name": "Service Name", "description": "Description here under 200 chars.", "category": "Category Name", "tags": ["tag-slug"]}';

function nameDescriptionCategory(categories: string): string {
  return `1. **Name**: The official service/company name (short, no taglines)
2. **Description**: A concise description (max 200 characters) of what the service does, written in third person, starting with a verb like "Provides", "Offers", "Delivers", etc.
3. **Category**: The most appropriate category from this list:
${categories}`;
}

function metadataPrompt(url: string, pageContent: string | null): string {
  const categories = classificationPromptBlock();
  if (pageContent && Array.from(pageContent.trim()).length > 100) {
    return `Analyze this cloud service website and provide metadata for an awesome list entry.

URL: ${url}

Page content:
${cut(pageContent, PROMPT_CONTENT)}

Based on the website content, provide:
${nameDescriptionCategory(categories)}

Respond in this exact JSON format only, no other text:
${METADATA_FORMAT}`;
  }
  return `I need metadata for a cloud service submission, but I couldn't fetch the website content (likely Cloudflare protected).

URL: ${url}

Based on your knowledge of this service (from the URL/domain), provide:
${nameDescriptionCategory(categories)}

If you don't recognize this service, make a reasonable guess based on the domain name.

Respond in this exact JSON format only, no other text:
${METADATA_FORMAT}`;
}

function fallbackPrompt(url: string): string {
  const domain = bareDomain(url);
  const categories = classificationPromptBlock();
  return `Evaluate this cloud service for an awesome list based on your knowledge.

URL: ${url}
Domain: ${domain}

Based on what you know about this service, assess these 3 criteria and provide evidence URLs where possible:
1. Transparent Public Pricing - public pricing page with actual prices shown
2. Usage-based Self-Service - can sign up and use without contacting sales
3. Production Indicators - public SLA or status page exists

Also provide:
- name: official service name (short, no taglines)
- description: what the service does (max 200 chars, start with "Provides", "Offers", "Delivers", etc.)
- category: best fit from this list:
${categories}
- recommendation: one sentence (e.g. "Pricing and status page found — looks legit" or "No SLA evidence found — review carefully")

If you cannot confirm a criterion, set passed to false and evidence to "Not found".

Respond in this exact JSON format only, no other text:
{
  "criteria": [
    {"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"},
    {"name": "Usage-based Self-Service", "passed": true, "evidence": "https://example.com/signup"},
    {"name": "Production Indicators", "passed": false, "evidence": "Not found"}
  ],
  "name": "Service Name",
  "description": "Description under 200 chars.",
  "category": "Category Name",
  "tags": ["tag-slug"],
  "recommendation": "One sentence recommendation"
}`;
}

/** Name, description, category and tags for an entry, or null on any failure (fail-open). */
export async function generateMetadata(
  url: string,
  pageContent: string | null,
  deps: EvaluateDeps = {}
): Promise<Metadata | null> {
  try {
    await assertPublicUrl(url, deps.lookup); // never hand a private URL to a third-party LLM
  } catch (e) {
    console.warn("generateMetadata refused:", e instanceof Error ? e.message : "unknown error");
    return null;
  }
  const call = deps.callClaude ?? defaultCallClaude;
  // Two attempts, like the Python job: an empty or unparseable answer is often a one-off.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { text } = await call({
        model: CLAUDE_MODEL,
        maxTokens: 1024,
        prompt: metadataPrompt(url, pageContent),
      });
      const metadata = extractJsonObject(text);
      normalizeClassification(metadata);
      truncateDescription(metadata);
      return metadata as unknown as Metadata;
    } catch (e) {
      console.warn(
        `generateMetadata attempt ${attempt}/2 failed:`,
        e instanceof Error ? e.message : "unknown error"
      );
    }
  }
  return null;
}

/** Last-resort evaluation from the model's own knowledge (no tool, no web access). */
export async function evaluateWithClaude(
  url: string,
  deps: EvaluateDeps = {}
): Promise<FallbackResult | null> {
  try {
    await assertPublicUrl(url, deps.lookup);
    const call = deps.callClaude ?? defaultCallClaude;
    const { text } = await call({
      model: CLAUDE_MODEL,
      maxTokens: 1024,
      prompt: fallbackPrompt(url),
    });
    if (!text.trim()) return null;
    const parsed = extractJson(text.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const data = parsed as Record<string, unknown>;
    if (!Array.isArray(data.criteria)) return null;
    const criteria = data.criteria as Criterion[];
    const score = criteria.filter((c) => Boolean((c as { passed?: unknown }).passed)).length;
    normalizeClassification(data);
    truncateDescription(data);
    if (typeof data.name !== "string" || typeof data.description !== "string") return null;
    return {
      criteria,
      score,
      name: data.name,
      description: data.description,
      category: String(data.category),
      tags: (data.tags as string[]) ?? [],
      recommendation: typeof data.recommendation === "string" ? data.recommendation : "",
      fetchMethod: "claude",
    };
  } catch (e) {
    console.warn("evaluateWithClaude failed:", e instanceof Error ? e.message : "unknown error");
    return null;
  }
}

const UNVERIFIED = "Could not verify (site protected)";

/** Evaluate a URL: the page cascade and heuristics, or the model's knowledge when no page loads. */
export async function evaluateService(
  url: string,
  deps: EvaluateDeps = {}
): Promise<ServiceResult> {
  await assertPublicUrl(url, deps.lookup); // throws UnsafeUrlError BEFORE any stage

  const page = await fetchPageWithFallback(url, deps);
  if (!page) {
    const ws = await evaluateWithClaude(url, deps);
    if (ws) {
      return {
        url,
        companyName: ws.name,
        score: ws.score,
        criteria: ws.criteria,
        fetchFailed: false,
        fetchMethod: ws.fetchMethod,
        needsManualReview: ws.score < 3,
        aiMetadata: {
          name: ws.name,
          description: ws.description,
          category: ws.category,
          tags: ws.tags,
        },
        recommendation: ws.recommendation,
        pageContent: "",
      };
    }
    return {
      url,
      companyName: extractCompanyName(url, null),
      score: 2,
      criteria: [
        { name: "Transparent Public Pricing", passed: null, evidence: UNVERIFIED },
        { name: "Usage-based Self-Service", passed: null, evidence: UNVERIFIED },
        { name: "Production Indicators", passed: null, evidence: UNVERIFIED },
      ],
      fetchFailed: true,
      fetchMethod: null,
      needsManualReview: true,
      pageContent: "",
    };
  }

  const criteria = [
    await checkPricing(page, deps),
    await checkSelfService(page, deps),
    await checkSla(page, deps),
  ];
  return {
    url,
    companyName: extractCompanyName(url, page),
    score: criteria.filter((c) => c.passed).length,
    criteria,
    fetchFailed: false,
    fetchMethod: page.source,
    pageContent: cut(page.text, MAX_PAGE_CONTENT),
  };
}
