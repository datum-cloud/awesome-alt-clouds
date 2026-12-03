import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { quickApprovable, quickWatchlistable } from "./submissions";

describe("quickApprovable (the Approve button on the submissions list)", () => {
  it("offers it for an evaluated row scoring 2 or 3", () => {
    expect(quickApprovable({ status: "evaluated", score: 3 })).toBe(true);
    expect(quickApprovable({ status: "evaluated", score: 2 })).toBe(true);
  });

  it("never offers it for a 1/3 or unscored row (those need an override on the detail page)", () => {
    expect(quickApprovable({ status: "evaluated", score: 1 })).toBe(false);
    expect(quickApprovable({ status: "evaluated", score: null })).toBe(false);
  });

  it.each(["queued", "evaluating", "approving", "approved", "rejected", "failed", "duplicate"])(
    "never offers it for a %s row",
    (status) => {
      expect(quickApprovable({ status, score: 3 })).toBe(false);
    }
  );

  it("the list page renders the button from quickApprovable and posts an approve with no overrides", () => {
    const src = readFileSync("src/pages/awesome/submissions/index.astro", "utf8");
    expect(src).toContain("quickApprovable(r)");
    expect(src).toContain('data-action="approve"');
    expect(src).toContain("api/awesome/submissions/");
    expect(src).toMatch(/action:\s*"approve",\s*overrides:\s*\{\}/);
  });
});

describe("Evaluate on the submissions list", () => {
  it("is offered by the same rule as the detail page (showEvaluate) and posts the evaluate action", () => {
    const src = readFileSync("src/pages/awesome/submissions/index.astro", "utf8");
    expect(src).toContain("showEvaluate(r)");
    expect(src).toContain('data-action="evaluate"');
  });
});

describe("quickWatchlistable (the Watchlist button on the submissions list)", () => {
  it("offers it only for an evaluated 1/3 row", () => {
    expect(quickWatchlistable({ status: "evaluated", score: 1 })).toBe(true);
    expect(quickWatchlistable({ status: "evaluated", score: 2 })).toBe(false);
    expect(quickWatchlistable({ status: "evaluated", score: null })).toBe(false);
    expect(quickWatchlistable({ status: "watchlisted", score: 1 })).toBe(false);
  });

  it("the list page renders it, and a Review link for every evaluated row", () => {
    const src = readFileSync("src/pages/awesome/submissions/index.astro", "utf8");
    expect(src).toContain("quickWatchlistable(r)");
    expect(src).toContain('data-action="watchlist"');
    expect(src).toMatch(/r\.status === "evaluated" &&[\s\S]*?Review/);
  });
});
