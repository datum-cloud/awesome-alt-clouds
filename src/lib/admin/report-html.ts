/**
 * The evaluation report as the admin console shows it. The stored markdown keeps the evaluator's
 * GitHub-era format (it is a byte-for-byte port of the Python report, pinned by golden fixtures),
 * so the display fixes happen here: emoji shortcodes, the old pull-request wording, and a line
 * break before the score.
 */
import { renderProfileMarkdown } from "../data/profiles";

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

const WORDING: [RegExp, string][] = [
  [/Will be included in PR but/g, "Qualifies for the list, but"],
  [/Will be included in PR/g, "Qualifies for the list"],
  [/Ready to Merge/g, "Qualifies"],
];

/** Utilities for the report container: fixed-width table columns and wrapping long URLs. */
export const REPORT_CLASS =
  "prose-content border-2 border-midnight bg-white p-4 text-sm" +
  " [&_table]:w-full [&_table]:table-fixed [&_th]:p-1 [&_th]:text-left [&_td]:p-1 [&_td]:align-top" +
  " [&_td]:[overflow-wrap:anywhere] [&_th:first-child]:w-44 [&_th:nth-child(2)]:w-16" +
  " [&_a]:[overflow-wrap:anywhere]";

export function renderReportHtml(md: string): string {
  let text = md.replace(/:([a-z_]+):/g, (all, code: string) => EMOJI[code] ?? all);
  for (const [re, to] of WORDING) text = text.replace(re, to);
  text = text.replace(/\n\*\*Score:\*\*/g, "  \n**Score:**");
  return renderProfileMarkdown(text);
}
