import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CloudWithSlug } from "./clouds";
import { renderLlmsFullTxt, renderLlmsTxt } from "./llms";

const FIXTURES = new URL("../../tests/fixtures/turso/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, FIXTURES), "utf8");

// Goldens were first produced by the (now removed) scripts/generate_llms.py from clouds.json,
// then regenerated from llms.ts when the Turso wording replaced the README/git-history lines.
// llms-full.txt embeds "as of <today>", so the date is pinned to the one in the golden.
const GOLDEN_DATE = "2026-11-25";
const clouds = JSON.parse(read("clouds.json")) as CloudWithSlug[];

describe("llms.txt renderers", () => {
  it("renderLlmsTxt matches the golden byte for byte", () => {
    expect(renderLlmsTxt(clouds)).toBe(read("llms.txt"));
  });

  it("renderLlmsFullTxt matches the golden byte for byte", () => {
    expect(renderLlmsFullTxt(clouds, GOLDEN_DATE)).toBe(read("llms-full.txt"));
  });

  it("describes Turso as the live source, not README/git history", () => {
    for (const text of [renderLlmsTxt(clouds), renderLlmsFullTxt(clouds, GOLDEN_DATE)]) {
      expect(text).not.toMatch(/PR merge|from git history|Canonical markdown source/);
    }
    expect(renderLlmsFullTxt(clouds, GOLDEN_DATE)).toMatch(/Turso/);
  });

  it("renderLlmsFullTxt defaults to today's date", () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(renderLlmsFullTxt(clouds)).toContain(`services as of ${today}`);
  });
});
