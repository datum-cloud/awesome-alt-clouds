/**
 * The evaluation report as the admin console and the public status pages show it. The stored markdown keeps the evaluator's
 * GitHub-era format (it is a byte-for-byte port of the Python report, pinned by golden fixtures),
 * so the display fixes happen here: emoji shortcodes, the old pull-request wording, and a line
 * break before the score.
 */
import { renderProfileMarkdown } from "./data/profiles";

const EMOJI: Record<string, string> = {
  green_circle: "🟢",
  yellow_circle: "🟡",
  orange_circle: "🟠",
  red_circle: "🔴",
  white_check_mark: "✅",
  x: "❌",
  grey_question: "❔",
  warning: "⚠️",
  mag: "🔍",
  rocket: "🚀",
};

// Seen by submitters too: say what the evaluation found, never promise the listing.
const WORDING: [RegExp, string][] = [
  [/Will be included in PR but/g, "Meets the inclusion criteria, but"],
  [
    /Will be included in PR/g,
    "Meets the inclusion criteria; a maintainer makes the final decision",
  ],
  [/Ready to Merge/g, "Meets all criteria"],
];

/** Utilities for the report container: fixed-width table columns and wrapping long URLs. */
export const REPORT_CLASS =
  "prose-content text-sm [&_table]:w-full [&_table]:table-fixed [&_th]:p-1 [&_th]:text-left [&_td]:p-1 [&_td]:align-top" +
  " [&_td]:[overflow-wrap:anywhere] [&_th:first-child]:w-44 [&_th:nth-child(2)]:w-16" +
  " [&_a]:[overflow-wrap:anywhere]";

/** `newTab` (admin console) opens the report's links without leaving the review. */
export function renderReportHtml(md: string, { newTab = false } = {}): string {
  let text = md.replace(/:([a-z_]+):/g, (all, code: string) => EMOJI[code] ?? all);
  for (const [re, to] of WORDING) text = text.replace(re, to);
  text = text.replace(/\n\*\*Score:\*\*/g, "  \n**Score:**");
  const html = renderProfileMarkdown(text);
  // The renderer escapes raw HTML, so every `<a ` here is a link it wrote.
  return newTab
    ? html.replaceAll("<a ", '<a target="_blank" rel="noopener noreferrer nofollow" ')
    : html;
}
