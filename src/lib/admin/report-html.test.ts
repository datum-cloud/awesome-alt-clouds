import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REPORT_CLASS, renderReportHtml } from "./report-html";

const md = `### Aethir

**URL:** https://aethir.com/
**Score:** 3/3 :green_circle: Ready to Merge

| Criteria | Status | Evidence |
|----------|--------|----------|
| Transparent Public Pricing | :white_check_mark: | Pricing information found |
| Production Indicators | :x: | No SLA |
| Usage-based Self-Service | :grey_question: | ? |

**AI-Generated Entry:**
- **Name:** Aethir

:white_check_mark: Will be included in PR
:warning: Will be included in PR but **requires manual verification** of criteria
`;

describe("renderReportHtml (the evaluation report in the admin console)", () => {
  const html = renderReportHtml(md);

  it("turns the GitHub emoji shortcodes into emoji", () => {
    expect(html).not.toMatch(/:[a-z_]+:/);
    for (const e of ["🟢", "✅", "❌", "❔", "⚠️"]) expect(html).toContain(e);
  });

  it("drops the pull-request wording of the old pipeline", () => {
    expect(html).not.toContain("Will be included in PR");
    expect(html).not.toContain("Ready to Merge");
    expect(html).toContain("Qualifies for the list");
  });

  it("puts the score on its own line", () => {
    expect(html).toMatch(/<br\s*\/?>\s*<strong>Score:<\/strong>/);
  });

  it("both detail pages render the report with it, inside the table-taming wrapper", () => {
    expect(REPORT_CLASS).toContain("table-fixed");
    expect(REPORT_CLASS).toContain("[overflow-wrap:anywhere]");
    for (const f of [
      "src/pages/awesome/submissions/[id].astro",
      "src/pages/awesome/graduations/[id].astro",
    ]) {
      const src = readFileSync(f, "utf8");
      expect(src).toContain("renderReportHtml(");
      expect(src).toContain("REPORT_CLASS");
    }
  });
});
