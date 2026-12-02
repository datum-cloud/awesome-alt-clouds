/** Markdown report for one evaluated service, ported from `generate_single_result_markdown`. */
import type { Metadata, ServiceResult } from "./evaluate-service";

export function renderResultMarkdown(result: ServiceResult, aiMetadata: Metadata | null): string {
  const { score, fetchFailed, needsManualReview, fetchMethod, recommendation } = result;
  let status: string;
  let emoji: string;
  if (fetchFailed) {
    status = "Needs Manual Review";
    emoji = "orange_circle";
  } else if (score === 3) {
    status = "Ready to Merge";
    emoji = "green_circle";
  } else if (score === 2) {
    status = "Needs Review";
    emoji = "yellow_circle";
  } else {
    status = "Does Not Meet Criteria";
    emoji = "red_circle";
  }
  const viaLlm = fetchMethod === "claude";
  const badge = viaLlm ? " *(verified via LLM)*" : "";

  let md = `### ${result.companyName}

**URL:** ${result.url}
**Score:** ${score}/3 :${emoji}: ${status}${badge}
`;
  if (viaLlm && recommendation) md += `\n> :mag: ${recommendation}\n`;
  if (fetchFailed) {
    md +=
      "\n:warning: **Could not fetch website** (likely Cloudflare protected). Criteria could not be verified automatically.\n\n";
  }
  md += `
| Criteria | Status | Evidence |
|----------|--------|----------|
`;
  for (const c of result.criteria) {
    const icon = c.passed === null ? ":grey_question:" : c.passed ? ":white_check_mark:" : ":x:";
    let evidence = c.evidence;
    if (viaLlm && evidence.startsWith("http")) evidence = `[${evidence}](${evidence})`;
    md += `| ${c.name} | ${icon} | ${evidence} |\n`;
  }
  if (aiMetadata) {
    md += `
**AI-Generated Entry:**
- **Name:** ${aiMetadata.name}
- **Description:** ${aiMetadata.description}
- **Category:** ${aiMetadata.category}
- **Tags:** ${(aiMetadata.tags ?? []).join(", ") || "none"}

`;
    md += needsManualReview
      ? ":warning: Will be included in PR but **requires manual verification** of criteria\n"
      : ":white_check_mark: Will be included in PR\n";
  } else if (score >= 2) {
    md += "\n:warning: Could not generate AI metadata\n";
  } else {
    md += "\n:x: Does not meet minimum criteria (2/3)\n";
  }
  return md;
}
