import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classificationPromptBlock, normalizeClassification } from "./classify";

// Recorded from scripts/lib/classification.py by scripts/record_eval_fixtures.py.
const golden = JSON.parse(
  readFileSync(join(process.cwd(), "tests/fixtures/eval/golden/classification.json"), "utf8")
) as {
  prompt_block: string;
  cases: { input: Record<string, unknown>; output: Record<string, unknown>; warnings: string[] }[];
};

describe("classificationPromptBlock", () => {
  it("is byte-identical to the Python prompt block", () => {
    expect(classificationPromptBlock()).toBe(golden.prompt_block);
  });
});

describe("normalizeClassification", () => {
  it.each(golden.cases.map((c, i) => [i, c] as const))("case %i matches Python", (_i, c) => {
    const data = JSON.parse(JSON.stringify(c.input)) as Record<string, unknown>;
    const warnings = normalizeClassification(data);
    expect(data).toEqual(c.output);
    expect(warnings).toEqual(c.warnings);
  });
  it("covers the interesting cases (invalid category, workload tag off-category, caps)", () => {
    const all = golden.cases.flatMap((c) => c.warnings).join("\n");
    expect(all).toMatch(/invalid category/);
    expect(all).toMatch(/dropped workload tag/);
    expect(all).toMatch(/dropped unknown tag/);
    expect(all).toMatch(/more than 4 workload tags/);
  });
});
