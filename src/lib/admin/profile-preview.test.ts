import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PAGE = "src/pages/admin/profiles/[slug].astro";
const read = (f: string) => readFileSync(f, "utf8");

describe("admin preview of a profile (/admin/profiles/<slug>/)", () => {
  it("exists, is never prerendered, and renders the public layout", () => {
    expect(existsSync(PAGE)).toBe(true);
    const src = read(PAGE);
    expect(src).toContain("export const prerender = false");
    expect(src).toContain("CloudDetail");
    expect(src).toContain("mergeCloudWithProfile(");
  });

  it("shows drafts and unpublished clouds, which the public page refuses", () => {
    const src = read(PAGE);
    expect(src).toContain("getProfile(");
    expect(src).not.toContain("isProfilePublished");
    expect(src).toContain("includeHidden: true");
  });

  it("can mark the profile reviewed (or back to draft) from the preview", () => {
    const src = read(PAGE);
    expect(src).toContain("api/admin/profiles/");
    expect(src).toMatch(/status:\s*to/);
  });

  it("the profiles list links drafts to the preview and drops the old 'previews show drafts' claim", () => {
    const src = read("src/pages/admin/profiles.astro");
    expect(src).toContain("admin/profiles/${p.slug}/");
    expect(src).not.toContain("previews also show drafts");
  });

  it("an approved submission links to its profile preview", () => {
    expect(read("src/pages/admin/submissions/[id].astro")).toContain(
      "admin/profiles/${s.cloudSlug}/"
    );
  });
});
