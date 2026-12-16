import { describe, expect, it } from "vitest";
import { findLinks, getText, hasMeaningfulContent, jinaMarkdownToHtml, parseHtml } from "./html";

describe("getText (bs4 get_text semantics)", () => {
  it("joins strings as they are, without a separator", () => {
    expect(getText(parseHtml("<p>Hello</p><p> World </p>"))).toBe("Hello World ");
  });
  it("strip joins the stripped strings with no separator", () => {
    expect(getText(parseHtml("<p>Hello</p><p> World </p>"), { strip: true })).toBe("HelloWorld");
  });
  it("honours a separator", () => {
    expect(getText(parseHtml("<p>a</p><p>b</p>"), { strip: true, separator: " " })).toBe("a b");
  });
  it("leaves out script and style content", () => {
    const root = parseHtml("<body>Visible<script>var secret=1</script><style>.x{}</style></body>");
    expect(getText(root)).toBe("Visible");
  });
  it("decodes entities", () => {
    expect(getText(parseHtml("<p>Fish &amp; Chips &lt;3</p>"))).toBe("Fish & Chips <3");
  });
});

describe("findLinks", () => {
  it("returns every anchor that has an href", () => {
    const links = findLinks(
      parseHtml('<a href="/a">A</a><a>no</a><a href="https://x.dev/b">B</a>')
    );
    expect(links.map((l) => [l.href, l.text])).toEqual([
      ["/a", "A"],
      ["https://x.dev/b", "B"],
    ]);
  });
});

describe("hasMeaningfulContent", () => {
  const filler = "word ".repeat(80);
  it("is true for real text plus a link", () => {
    expect(hasMeaningfulContent(`<body><p>${filler}</p><a href="/x">x</a></body>`)).toBe(true);
  });
  it("is false for an SPA shell (little text)", () => {
    expect(hasMeaningfulContent('<div id="root"></div><a href="/x">x</a>')).toBe(false);
  });
  it("is false for long text without any link", () => {
    expect(hasMeaningfulContent(`<body><p>${filler}</p></body>`)).toBe(false);
  });
});

describe("jinaMarkdownToHtml", () => {
  it("turns markdown links into anchors and keeps the full text", () => {
    const html = jinaMarkdownToHtml(
      "# Title\nSee [Pricing](https://x.dev/pricing) and [Docs](http://x.dev/d)."
    );
    const links = findLinks(parseHtml(html));
    expect(links.map((l) => [l.text, l.href])).toEqual([
      ["Pricing", "https://x.dev/pricing"],
      ["Docs", "http://x.dev/d"],
    ]);
    expect(getText(parseHtml(html))).toContain("# Title");
  });
  it("ignores relative markdown links like the Python helper", () => {
    const html = jinaMarkdownToHtml("[Rel](/pricing)");
    expect(findLinks(parseHtml(html))).toEqual([]);
  });
});
