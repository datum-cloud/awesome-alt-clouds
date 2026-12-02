import { describe, expect, it, vi } from "vitest";
import { fetchPageWithFallback, probeUrl } from "./fetch-page";

const URL_ = "https://example.com/";
const filler = "word ".repeat(80);
const realHtml = `<html><body><p>${filler}</p><a href="/pricing">Pricing</a></body></html>`;
const realMarkdown = `# Example\n${filler}\nSee [Pricing](https://example.com/pricing).`;
const lookup = vi.fn(async () => ["8.8.8.8"]);

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
function router(handler: Handler) {
  return vi.fn<typeof fetch>(async (input, init) => handler(String(input), init ?? {}));
}
const header = (init: RequestInit, name: string) =>
  (init.headers as Record<string, string> | undefined)?.[name];

describe("fetchPageWithFallback", () => {
  it("returns the Jina markdown page when it has real content", async () => {
    const fetchImpl = router(() => new Response(realMarkdown));
    const page = await fetchPageWithFallback(URL_, { fetchImpl, lookup });
    expect(page?.source).toBe("jina");
    expect(page?.finalUrl).toBe(URL_);
    expect(page?.html).toContain('<a href="https://example.com/pricing">Pricing</a>');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe("https://r.jina.ai/https://example.com/");
    expect(header(init as RequestInit, "Accept")).toBe("text/plain");
  });

  it("falls to Jina HTML mode when the markdown is too thin", async () => {
    const fetchImpl = router((_u, init) =>
      header(init, "X-Return-Format") === "html" ? new Response(realHtml) : new Response("tiny")
    );
    const page = await fetchPageWithFallback(URL_, { fetchImpl, lookup });
    expect(page?.source).toBe("jina");
    expect(page?.html).toBe(realHtml);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("falls to a direct fetch when both Jina modes fail, and reports the final URL", async () => {
    const fetchImpl = router((url) => {
      if (url.startsWith("https://r.jina.ai/")) return new Response("err", { status: 500 });
      if (url === URL_) return new Response(null, { status: 301, headers: { Location: "/home" } });
      return new Response(realHtml);
    });
    const page = await fetchPageWithFallback(URL_, { fetchImpl, lookup });
    expect(page?.source).toBe("direct");
    expect(page?.finalUrl).toBe("https://example.com/home");
    expect(page?.text).toContain("word word");
  });

  it("retries a Cloudflare challenge and then gives up", async () => {
    const fetchImpl = router((url) =>
      url.startsWith("https://r.jina.ai/")
        ? new Response("err", { status: 500 })
        : new Response("<html>Just a moment... cloudflare challenge</html>")
    );
    const page = await fetchPageWithFallback(URL_, { fetchImpl, lookup });
    expect(page).toBeNull();
    const direct = fetchImpl.mock.calls.filter(([u]) => String(u) === URL_);
    expect(direct).toHaveLength(3);
  });

  it("retries a 403 on the direct fetch and then returns null", async () => {
    const fetchImpl = router((url) =>
      url.startsWith("https://r.jina.ai/")
        ? new Response("err", { status: 500 })
        : new Response("denied", { status: 403 })
    );
    expect(await fetchPageWithFallback(URL_, { fetchImpl, lookup })).toBeNull();
    expect(fetchImpl.mock.calls.filter(([u]) => String(u) === URL_)).toHaveLength(3);
  });

  it("never sends an unsafe URL to Jina or anywhere else", async () => {
    const fetchImpl = router(() => new Response("x"));
    const privateLookup = vi.fn(async () => ["10.0.0.5"]);
    expect(await fetchPageWithFallback(URL_, { fetchImpl, lookup: privateLookup })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await fetchPageWithFallback("http://127.0.0.1/", { fetchImpl, lookup })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("probeUrl", () => {
  it("returns the page for a 200 with enough content", async () => {
    const fetchImpl = router(() => new Response(realHtml));
    const page = await probeUrl("https://example.com/pricing", { fetchImpl, lookup });
    expect(page?.source).toBe("direct");
    expect(page?.finalUrl).toBe("https://example.com/pricing");
  });
  it("returns null for a 404 and for a near-empty body", async () => {
    expect(
      await probeUrl("https://example.com/x", {
        fetchImpl: router(() => new Response("nope", { status: 404 })),
        lookup,
      })
    ).toBeNull();
    expect(
      await probeUrl("https://example.com/x", {
        fetchImpl: router(() => new Response("tiny")),
        lookup,
      })
    ).toBeNull();
  });
});
