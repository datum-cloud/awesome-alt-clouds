import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanProfileList, cleanProfileText } from "./profile-text";

const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "tests/fixtures/intake/profile_text.json"), "utf8")
) as { cases: { in: string; out: string | null }[] };

describe("cleanProfileText (shared fixture)", () => {
  it.each(fixture.cases.map((c) => [c.in, c.out] as const))("%j -> %j", (input, out) => {
    expect(cleanProfileText(input)).toBe(out);
  });
  it("maps null/undefined to null and drops empty list items", () => {
    expect(cleanProfileText(undefined)).toBeNull();
    expect(cleanProfileList(["<b>EU</b>", "<>", 3])).toEqual(["bEU/b", "3"]);
    expect(cleanProfileList("not a list")).toEqual([]);
  });
});
