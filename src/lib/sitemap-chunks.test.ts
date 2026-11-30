import { describe, expect, it } from "vitest";
import {
  buildSitemapChunks,
  chunkFileName,
  chunkFromParam,
  renderSitemap,
  renderSitemapIndex,
} from "./sitemap-chunks";

const chunks = buildSitemapChunks({
  categorySlugs: ["infrastructure-clouds", "workload-clouds"],
  profileSlugs: ["arcade", "hetzner"],
  postSlugs: ["hello-world"],
});

describe("buildSitemapChunks", () => {
  it("puts each URL kind in its chunk with the old changefreq/priority", () => {
    expect(chunks.blog).toEqual([
      { loc: "https://www.alt-cloud.org/blog/", changefreq: "weekly", priority: 0.8 },
      { loc: "https://www.alt-cloud.org/blog/hello-world/", changefreq: "weekly", priority: 0.8 },
    ]);
    expect(chunks.clouds).toEqual([
      { loc: "https://www.alt-cloud.org/arcade/", changefreq: "monthly", priority: 0.7 },
      { loc: "https://www.alt-cloud.org/hetzner/", changefreq: "monthly", priority: 0.7 },
    ]);
    expect(chunks.categories.map((e) => e.loc)).toEqual([
      "https://www.alt-cloud.org/categories/infrastructure-clouds/",
      "https://www.alt-cloud.org/categories/workload-clouds/",
    ]);
    expect(chunks.categories.every((e) => e.changefreq === "weekly" && e.priority === 0.75)).toBe(
      true
    );
  });

  it("lists the home page and the other static pages in the pages chunk", () => {
    expect(chunks.pages.map((e) => e.loc)).toEqual([
      "https://www.alt-cloud.org/",
      "https://www.alt-cloud.org/list/",
      "https://www.alt-cloud.org/definitions/",
      "https://www.alt-cloud.org/submit/",
      "https://www.alt-cloud.org/watchlist/",
      "https://www.alt-cloud.org/compare/",
      "https://www.alt-cloud.org/extension/",
    ]);
  });
});

describe("chunk names", () => {
  it("maps file names and route params both ways", () => {
    expect(chunkFileName("blog")).toBe("sitemap-blog-0.xml");
    expect(chunkFromParam("blog-0")).toBe("blog");
    expect(chunkFromParam("pages-0")).toBe("pages");
    expect(chunkFromParam("blog")).toBeUndefined();
    expect(chunkFromParam("nope-0")).toBeUndefined();
    expect(chunkFromParam(undefined)).toBeUndefined();
  });
});

describe("XML rendering", () => {
  it("escapes URLs and omits absent changefreq/priority", () => {
    const xml = renderSitemap([{ loc: "https://x.test/a?b=1&c=<2>" }]);
    expect(xml).toContain("<url><loc>https://x.test/a?b=1&amp;c=&lt;2&gt;</loc></url>");
    expect(xml).not.toContain("changefreq");
  });

  it("renders a sitemap index", () => {
    expect(renderSitemapIndex(["https://x.test/sitemap-blog-0.xml"])).toContain(
      "<sitemap><loc>https://x.test/sitemap-blog-0.xml</loc></sitemap>"
    );
  });
});
