import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "../db";
import { clearCache } from "./cache";
import {
  getProfile,
  getProfiles,
  getPublishableProfiles,
  isSafeMarkdownUrl,
  renderProfileMarkdown,
  safeHttpUrl,
} from "./profiles";
import { createTestDb, type TestDb } from "./test-db";

const ENV_KEYS = ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "DATA_ENV", "TURSO_ORG"] as const;

describe("profiles", () => {
  let db: TestDb;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    db = await createTestDb();
    process.env.TURSO_DATABASE_URL = db.url;
    process.env.DATA_ENV = "local";
    resetDb();
    clearCache();

    const cloud = `INSERT INTO clouds (id, slug, name, url, description, score, category)
                   VALUES (?, ?, ?, ?, ?, 3, 'Workload Clouds')`;
    const profile = `INSERT INTO profiles (cloud_id, status, tagline, headquarters, founded_year,
                       pricing_model, open_source, logo, regions, services, socials, body_md)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const update = `INSERT INTO profile_updates (cloud_id, date, kind, title, body, url)
                    VALUES (?, ?, ?, ?, ?, ?)`;
    await db.client.batch(
      [
        { sql: cloud, args: [1, "reviewed-co", "Reviewed Co", "https://r.example", "R."] },
        { sql: cloud, args: [2, "draft-co", "Draft Co", "https://d.example", "D."] },
        {
          sql: profile,
          args: [
            1,
            "reviewed",
            "Fast",
            "Berlin",
            2020,
            "hourly",
            1,
            null,
            '["eu","us"]',
            "[]",
            '{"github":"https://github.com/r"}',
            "## Overview\n\nHello **world**.\n",
          ],
        },
        {
          sql: profile,
          args: [2, "draft", null, null, null, null, null, null, "[]", "[]", "{}", ""],
        },
        { sql: update, args: [1, "2026-01-05", "launch", "Old", "old body", null] },
        { sql: update, args: [1, "2026-03-10", "pricing", "New", "new body", "https://u.example"] },
        { sql: update, args: [2, "2026-02-01", "x", "Bad", "b", "javascript:alert(1)"] },
        { sql: update, args: [2, "2026-01-01", "x", "Junk", "b", "not a url"] },
      ],
      "write"
    );
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetDb();
    clearCache();
    db.client.close();
  });

  it("draft profile hidden in production", async () => {
    const ids = (await getPublishableProfiles(false)).map((p) => p.id);
    expect(ids).toEqual(["reviewed-co"]);
  });

  it("draft profile visible when preview", async () => {
    const ids = (await getPublishableProfiles(true)).map((p) => p.id).sort();
    expect(ids).toEqual(["draft-co", "reviewed-co"]);
  });

  it("bodyHtml renders markdown headings", async () => {
    const profile = await getProfile("reviewed-co");
    expect(profile?.bodyHtml).toContain("<h2>Overview</h2>");
    expect(profile?.bodyHtml).toContain("<strong>world</strong>");
  });

  it("updates sorted newest first", async () => {
    const profile = await getProfile("reviewed-co");
    const updates = profile?.data.updates ?? [];
    expect(updates.map((u) => u.title)).toEqual(["New", "Old"]);
    expect(updates[0].date).toBeInstanceOf(Date);
    expect(updates[0].date.toISOString().slice(0, 10)).toBe("2026-03-10");
    expect(updates[0].url).toBe("https://u.example");
    expect("url" in updates[1]).toBe(false);
  });

  it("maps columns to the old frontmatter shape", async () => {
    const [draft, reviewed] = [await getProfile("draft-co"), await getProfile("reviewed-co")];
    expect(reviewed?.data).toMatchObject({
      status: "reviewed",
      tagline: "Fast",
      headquarters: "Berlin",
      foundedYear: 2020,
      pricingModel: "hourly",
      openSource: true,
      regions: ["eu", "us"],
      socials: { github: "https://github.com/r" },
    });
    // Empty JSON defaults and NULLs read as absent, like an omitted frontmatter key.
    expect(reviewed?.data.services).toBeUndefined();
    expect(reviewed?.data.logo).toBeUndefined();
    expect(draft?.data.status).toBe("draft");
    expect(Object.keys(draft?.data ?? {}).sort()).toEqual(["status", "updates"]);
    expect(await getProfile("nope")).toBeUndefined();
    expect((await getProfiles()).length).toBe(2);
  });

  it("socials keep only http(s) URLs", async () => {
    await db.client.batch(
      [
        {
          sql: `INSERT INTO clouds (id, slug, name, url, description, score, category)
                VALUES (3, 'social-co', 'Social Co', 'https://s.example', 'S.', 3, 'Workload Clouds')`,
          args: [],
        },
        {
          sql: `INSERT INTO profiles (cloud_id, status, regions, services, socials, body_md)
                VALUES (3, 'reviewed', '[]', '[]', ?, '')`,
          args: [
            JSON.stringify({
              x: "javascript:alert(1)",
              linkedin: "https://linkedin.com/company/s",
              github: "data:text/html,hi",
              website: "/relative",
            }),
          ],
        },
        {
          sql: `INSERT INTO clouds (id, slug, name, url, description, score, category)
                VALUES (4, 'bad-co', 'Bad Co', 'https://b.example', 'B.', 3, 'Workload Clouds')`,
          args: [],
        },
        {
          sql: `INSERT INTO profiles (cloud_id, status, regions, services, socials, body_md)
                VALUES (4, 'reviewed', '[]', '[]', ?, '')`,
          args: [JSON.stringify({ github: "vbscript:x", website: "not a url" })],
        },
      ],
      "write"
    );
    expect((await getProfile("social-co"))?.data.socials).toEqual({
      linkedin: "https://linkedin.com/company/s",
    });
    expect((await getProfile("bad-co"))?.data.socials).toBeUndefined();
  });

  it("update links keep only http(s) URLs", async () => {
    const updates = (await getProfile("draft-co"))?.data.updates ?? [];
    expect(updates.map((u) => u.title)).toEqual(["Bad", "Junk"]);
    for (const u of updates) expect("url" in u).toBe(false);
    expect(safeHttpUrl("http://a.example/x")).toBe("http://a.example/x");
    expect(safeHttpUrl("data:text/html,hi")).toBeUndefined();
    expect(safeHttpUrl("/relative")).toBeUndefined();
  });
});

describe("renderProfileMarkdown sanitizes", () => {
  it("escapes raw HTML blocks and inline tags", () => {
    const html = renderProfileMarkdown(
      '<script>alert(1)</script>\n\nText <img src=x onerror="alert(1)"> more\n\n<iframe src="https://e.example"></iframe>\n'
    );
    expect(html).not.toMatch(/<script|<img|<iframe/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("&lt;iframe");
  });

  it.each([
    "[x](javascript:alert(1))",
    "[x](JavaScript:alert(1))",
    "[x](&#106;avascript:alert(1))",
    "[x](vbscript:msgbox)",
    "[x](data:text/html,hi)",
    "<javascript:alert(1)>",
    "![pic](javascript:alert(1))",
    "[x](java&Tab;script:alert(1))",
    "[x](java&NewLine;script:alert(1))",
    "[x](&Tab;javascript:alert(1))",
    "[x](&#99999999;)",
    "[x](&#x110000;)",
    "![pic](java&Tab;script:alert(1))",
    "[x](https&colon;//example.com)",
  ])("drops unsafe target %s", (md) => {
    const html = renderProfileMarkdown(md);
    // The target may survive as plain text, never as an attribute.
    expect(html).not.toMatch(/href=|src=/);
    expect(html).not.toMatch(/<a\b|<img\b/);
  });

  it("keeps the link text when dropping an unsafe href", () => {
    expect(renderProfileMarkdown("[click **me**](javascript:alert(1))")).toBe(
      "<p>click <strong>me</strong></p>\n"
    );
  });

  it("leaves normal markdown unchanged", () => {
    const md = [
      "## Heading",
      "",
      "- one",
      "- two",
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "[site](https://example.com/) [mail](mailto:a@example.com) [rel](/list/) [frag](#top)",
      "",
      "![logo](https://example.com/l.png)",
    ].join("\n");
    const html = renderProfileMarkdown(md);
    expect(html).toContain("<h2>Heading</h2>");
    expect(html).toContain("<ul>\n<li>one</li>\n<li>two</li>\n</ul>");
    expect(html).toContain("<table>");
    expect(html).toContain("<td>1</td>");
    expect(html).toContain('<a href="https://example.com/">site</a>');
    expect(html).toContain('<a href="mailto:a@example.com">mail</a>');
    expect(html).toContain('<a href="/list/">rel</a>');
    expect(html).toContain('<a href="#top">frag</a>');
    expect(html).toContain('<img src="https://example.com/l.png" alt="logo">');
  });

  it.each([
    "java&Tab;script:alert(1)",
    "java&NewLine;script:alert(1)",
    "&Tab;javascript:alert(1)",
    "&#99999999;",
    "&#x110000;",
    "&#106avascript:alert(1)",
    "java\tscript:alert(1)",
    " javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,x",
    "/path&amp;x",
    "",
  ])("isSafeMarkdownUrl(%j) is false and does not throw", (href) => {
    if (href === "") {
      // Empty target is a relative self-link, harmless.
      expect(isSafeMarkdownUrl(href)).toBe(true);
      return;
    }
    expect(() => isSafeMarkdownUrl(href)).not.toThrow();
    expect(isSafeMarkdownUrl(href)).toBe(false);
  });

  it.each([
    "https://example.com/a?b=1&c=2",
    "HTTP://example.com",
    "mailto:a@example.com",
    "/list/",
    "./x",
    "../x",
    "#top",
    "?q=1",
    "docs/page:1",
    "page",
  ])("isSafeMarkdownUrl(%j) is true", (href) => {
    expect(isSafeMarkdownUrl(href)).toBe(true);
  });

  it("never throws on out-of-range character references", () => {
    expect(() =>
      renderProfileMarkdown("[x](&#99999999;) &#x110000; ![y](&#x110000;)")
    ).not.toThrow();
  });
});
