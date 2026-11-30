import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanFreeText, cleanReadmeText, cleanReadmeUrl } from "./readme-text";

// Shared with tests/test_readme_text.py: the Python and TypeScript validators must agree.
const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "tests/fixtures/intake/readme_text.json"), "utf8")
) as Record<"name" | "description" | "url", { accepted: string[]; rejected: string[] }>;

describe.each(["name", "description"] as const)("cleanReadmeText %s", (field) => {
  it.each(fixture[field].accepted)("accepts %j", (v) => {
    const r = cleanReadmeText(field, v);
    expect(r).toEqual({ ok: true, value: v.trim() });
  });
  it.each(fixture[field].rejected)("rejects %j", (v) => {
    expect(cleanReadmeText(field, v).ok).toBe(false);
  });
});

describe("cleanReadmeUrl", () => {
  it.each(fixture.url.accepted)("accepts %j", (v) => {
    expect(cleanReadmeUrl(v).ok).toBe(true);
  });
  it.each(fixture.url.rejected)("rejects %j", (v) => {
    expect(cleanReadmeUrl(v).ok).toBe(false);
  });
});

it("rejects non-strings", () => {
  expect(cleanReadmeText("name", 5).ok).toBe(false);
});

describe("cleanFreeText (mirrors clean_free_text in Python)", () => {
  it("returns null for absent or blank text and trims the rest", () => {
    expect(cleanFreeText("reason", undefined)).toEqual({ ok: true, value: null });
    expect(cleanFreeText("reason", null)).toEqual({ ok: true, value: null });
    expect(cleanFreeText("reason", "  \n ")).toEqual({ ok: true, value: null });
    expect(cleanFreeText("reason", " ok [x] <b>\nline2\ttab ")).toEqual({
      ok: true,
      value: "ok [x] <b>\nline2\ttab",
    });
    expect(cleanFreeText("reason", "x".repeat(1000)).ok).toBe(true);
  });
  it.each([
    "x".repeat(1001),
    "a\u0000b",
    "a\u001bb",
    "a\u2028b",
    "a\u0085b",
    "a\u202eb",
    "a\u2066b",
    "a\u2069b",
    5,
  ])("rejects %j", (v) => {
    expect(cleanFreeText("reason", v).ok).toBe(false);
  });
});
