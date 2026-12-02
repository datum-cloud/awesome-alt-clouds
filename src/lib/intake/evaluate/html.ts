/**
 * Small HTML helpers that behave like the BeautifulSoup calls the Python evaluator relies on
 * (`get_text`, `find_all('a', href=True)`), so the heuristics port line for line.
 */
import { HTMLElement, NodeType, parse, type Node, type TextNode } from "node-html-parser";

export function parseHtml(html: string): HTMLElement {
  // script/style bodies stay raw text (skipped by getText); noscript and pre parse normally,
  // like Python's html.parser.
  return parse(html, { blockTextElements: { script: true, style: true } });
}

const SKIPPED = new Set(["script", "style", "template"]);

function* strings(node: Node): Generator<string> {
  if (node.nodeType === NodeType.TEXT_NODE) {
    yield (node as TextNode).text;
  } else if (node.nodeType === NodeType.ELEMENT_NODE) {
    const tag = ((node as HTMLElement).rawTagName ?? "").toLowerCase();
    if (SKIPPED.has(tag)) return;
    for (const child of node.childNodes) yield* strings(child);
  }
}

/** bs4 `get_text(separator, strip)`: strings joined as they are; `strip` trims each and drops empties. */
export function getText(
  root: HTMLElement,
  opts: { strip?: boolean; separator?: string } = {}
): string {
  let parts = [...strings(root)];
  if (opts.strip) parts = parts.map((s) => s.trim()).filter(Boolean);
  return parts.join(opts.separator ?? "");
}

export interface Link {
  href: string;
  text: string;
}

/** Every `<a href>` in document order. */
export function findLinks(root: HTMLElement): Link[] {
  return root
    .querySelectorAll("a")
    .filter((a) => a.hasAttribute("href"))
    .map((a) => ({ href: a.getAttribute("href") ?? "", text: a.text }));
}

/** Real rendered content, not an SPA shell: more than 200 characters of text and a link. */
export function hasMeaningfulContent(html: string): boolean {
  const root = parseHtml(html);
  return getText(root, { strip: true }).length > 200 && findLinks(root).length >= 1;
}

/**
 * Jina Reader's default mode returns rendered markdown. Build a minimal HTML document from its
 * absolute links plus the full text, so link and text searches keep working.
 */
export function jinaMarkdownToHtml(markdown: string): string {
  const parts = ["<html><body>"];
  for (const m of markdown.matchAll(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g)) {
    parts.push(`<a href="${m[2]}">${m[1]}</a>`);
  }
  parts.push(`<div>${markdown}</div>`);
  parts.push("</body></html>");
  return parts.join("\n");
}
