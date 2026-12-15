import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Criterion } from "../criteria";
import { LlmError, type ClaudeRequest, type ClaudeResult } from "./llm";
import {
  evaluateService,
  evaluateWithClaude,
  generateMetadata,
  type Metadata,
  type ServiceResult,
} from "./evaluate-service";
import { renderResultMarkdown } from "./report";
import { UnsafeUrlError } from "./safe-fetch";

const read = (name: string) =>
  JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/eval/golden", name), "utf8"));

interface Recorded {
  name: string;
  url: string;
  content?: string | null;
  answer: string;
  calls: { model: string; max_tokens: number; prompt: string }[];
  result: Record<string, unknown> | null;
}
const llm = read("llm.json") as { metadata: Recorded[]; fallback: Recorded[] };
const markdown = read("markdown.json") as {
  result: Record<string, unknown>;
  ai_metadata: Metadata | null;
  markdown: string;
}[];

const lookup = vi.fn(async () => ["8.8.8.8"]);
function claudeReturning(text: string) {
  return vi.fn<(req: ClaudeRequest) => Promise<ClaudeResult>>(async () => ({
    text,
    stopReason: "end_turn",
  }));
}

describe("generateMetadata replays the Python Claude call", () => {
  it.each(llm.metadata.map((c) => [c.name, c] as const))("%s", async (_n, c) => {
    const callClaude = claudeReturning(c.answer);
    const result = await generateMetadata(c.url, c.content ?? null, { callClaude, lookup });
    expect(result).toEqual(c.result);
    // Python's generate_metadata retries a failed answer once; the recording is one call.
    expect(callClaude).toHaveBeenCalledTimes(c.result === null ? 2 : 1);
    const req = callClaude.mock.calls[0][0];
    expect(req.prompt).toBe(c.calls[0].prompt);
    expect(req.model).toBe(c.calls[0].model);
    expect(req.maxTokens).toBe(c.calls[0].max_tokens);
  });
  it("returns null for a private URL and never calls the model", async () => {
    const callClaude = claudeReturning("{}");
    const result = await generateMetadata("https://x.example/", "text", {
      callClaude,
      lookup: async () => ["10.0.0.1"],
    });
    expect(result).toBeNull();
    expect(callClaude).not.toHaveBeenCalled();
  });
  it("retries once after an unparseable answer", async () => {
    const callClaude = vi
      .fn()
      .mockResolvedValueOnce({ text: "Sorry, try again." })
      .mockResolvedValueOnce({
        text: 'Sure! {"name": "X", "description": "Hosts x.", "category": "Infrastructure Clouds", "tags": []}',
      });
    const result = await generateMetadata("https://x.example/", "t".repeat(200), {
      callClaude,
      lookup,
    });
    expect(result?.name).toBe("X");
    expect(callClaude).toHaveBeenCalledTimes(2);
  });
  it("returns null when the model call fails", async () => {
    const callClaude = vi.fn(async () => {
      throw new LlmError("boom");
    });
    expect(
      await generateMetadata("https://x.example/", "t".repeat(200), { callClaude, lookup })
    ).toBeNull();
  });
});

describe("evaluateWithClaude replays the Python fallback", () => {
  it.each(llm.fallback.map((c) => [c.name, c] as const))("%s", async (_n, c) => {
    const callClaude = claudeReturning(c.answer);
    const result = await evaluateWithClaude(c.url, { callClaude, lookup });
    if (c.result === null) {
      expect(result).toBeNull();
    } else {
      const r = c.result as Record<string, unknown>;
      expect(result).toEqual({
        criteria: r.criteria,
        score: r.score,
        name: r.name,
        description: r.description,
        category: r.category,
        tags: r.tags,
        recommendation: r.recommendation,
        fetchMethod: "claude",
      });
    }
    if (c.calls.length > 0) {
      const req = callClaude.mock.calls[0][0];
      expect(req.prompt).toBe(c.calls[0].prompt);
      expect(req.model).toBe(c.calls[0].model);
      expect(req.maxTokens).toBe(c.calls[0].max_tokens);
    }
  });
});

describe("renderResultMarkdown replays the Python report", () => {
  it.each(markdown.map((m, i) => [i, m] as const))("case %i", (_i, m) => {
    const r = m.result as Record<string, unknown>;
    const result: ServiceResult = {
      url: String(r.url),
      companyName: String(r.company_name),
      score: Number(r.score),
      criteria: r.criteria as Criterion[],
      fetchFailed: Boolean(r.fetch_failed ?? false),
      fetchMethod: (r.fetch_method ?? null) as ServiceResult["fetchMethod"],
      needsManualReview: Boolean(r.needs_manual_review ?? false),
      recommendation: String(r.recommendation ?? ""),
      pageContent: "",
    };
    expect(renderResultMarkdown(result, m.ai_metadata)).toBe(m.markdown);
  });
});

const filler = "Acme builds dependable infrastructure. ".repeat(10);
const goodMarkdown =
  `# Acme\n${filler}\nPlans from $20/month. Get started free and sign up today.\n` +
  `[Status](https://status.acme.example) [Docs](https://acme.example/docs)`;

function router(handler: (url: string) => Response) {
  return vi.fn<typeof fetch>(async (input) => handler(String(input)));
}

describe("evaluateService", () => {
  it("refuses a private URL before any request", async () => {
    const fetchImpl = router(() => new Response("x"));
    await expect(
      evaluateService("https://internal.example/", { fetchImpl, lookup: async () => ["10.0.0.5"] })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("scores the three criteria in order and keeps the page text", async () => {
    const fetchImpl = router((url) =>
      url.startsWith("https://r.jina.ai/")
        ? new Response(goodMarkdown)
        : new Response("nf", { status: 404 })
    );
    const r = await evaluateService("https://acme.example/", { fetchImpl, lookup });
    expect(r.criteria.map((c) => c.name)).toEqual([
      "Transparent Public Pricing",
      "Usage-based Self-Service",
      "Production Indicators",
    ]);
    expect(r.score).toBe(r.criteria.filter((c) => c.passed).length);
    expect(r.score).toBe(3);
    expect(r.fetchMethod).toBe("jina");
    expect(r.fetchFailed).toBe(false);
    expect(r.pageContent.length).toBeGreaterThan(0);
    expect(r.pageContent.length).toBeLessThanOrEqual(20000);
  });

  it("asks Claude from its knowledge when every page fetch fails", async () => {
    const answer = JSON.stringify({
      criteria: [
        {
          name: "Transparent Public Pricing",
          passed: true,
          evidence: "https://acme.example/pricing",
        },
        { name: "Usage-based Self-Service", passed: true, evidence: "https://acme.example/signup" },
        { name: "Production Indicators", passed: false, evidence: "Not found" },
      ],
      name: "Acme",
      description: "Provides GPU cloud.",
      category: "Workload Clouds",
      tags: ["batch-gpu"],
      recommendation: "Looks fine",
    });
    const r = await evaluateService("https://acme.example/", {
      fetchImpl: router(() => new Response("down", { status: 500 })),
      lookup,
      callClaude: claudeReturning(answer),
    });
    expect(r.fetchMethod).toBe("claude");
    expect(r.score).toBe(2);
    expect(r.needsManualReview).toBe(true);
    expect(r.aiMetadata).toEqual({
      name: "Acme",
      description: "Provides GPU cloud.",
      category: "Workload Clouds",
      tags: ["batch-gpu"],
    });
    expect(r.pageContent).toBe("");
  });

  it("returns the could-not-verify result when the fetch and the model both fail", async () => {
    const r = await evaluateService("https://www.acme.example/", {
      fetchImpl: router(() => new Response("down", { status: 500 })),
      lookup,
      callClaude: vi.fn(async () => {
        throw new LlmError("no key");
      }),
    });
    expect(r.fetchFailed).toBe(true);
    expect(r.fetchMethod).toBeNull();
    expect(r.score).toBe(2);
    expect(r.needsManualReview).toBe(true);
    expect(r.criteria.every((c) => c.passed === null)).toBe(true);
    expect(r.criteria[0].evidence).toBe("Could not verify (site protected)");
    expect(r.companyName).toBe("Acme");
  });
});
