import { describe, expect, it } from "vitest";
import { escapeHtml, safeHttpUrl } from "./html-escape";
import { renderVisitLink } from "./external-link-icon";

describe("escapeHtml", () => {
  it("escapes markup and quotes", () => {
    expect(escapeHtml(`<img src=x onerror='a("b")'> & co`)).toBe(
      "&lt;img src=x onerror=&#39;a(&quot;b&quot;)&#39;&gt; &amp; co"
    );
  });
});

describe("safeHttpUrl", () => {
  it.each(["javascript:alert(1)", "data:text/html,x", "not a url", ""])("rejects %j", (u) => {
    expect(safeHttpUrl(u)).toBeNull();
  });
  it("keeps http(s) URLs", () => {
    expect(safeHttpUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
  });
});

describe("renderVisitLink", () => {
  it("drops non-http links and escapes the attribute", () => {
    expect(renderVisitLink("javascript:alert(1)")).toBe("");
    const html = renderVisitLink('https://example.com/"><script>');
    expect(html).not.toContain("<script>");
    expect(html).toContain('href="https://example.com/%22%3E%3Cscript%3E"');
  });
});
