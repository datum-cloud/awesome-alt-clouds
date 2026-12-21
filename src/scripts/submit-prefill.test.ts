import { describe, expect, it } from "vitest";
import { prefillUrlFromQuery } from "./submit-prefill";

describe("prefillUrlFromQuery", () => {
  it("returns an https origin as sent by the extension", () => {
    expect(prefillUrlFromQuery("?url=https%3A%2F%2Fexample.com")).toBe("https://example.com/");
  });

  it("keeps a path and query", () => {
    expect(prefillUrlFromQuery("?url=https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
  });

  it("accepts http", () => {
    expect(prefillUrlFromQuery("?url=http://example.com")).toBe("http://example.com/");
  });

  it.each([
    "",
    "?",
    "?url=",
    "?url=%20",
    "?other=https://example.com",
    "?url=javascript:alert(1)",
    "?url=data:text/html,<b>x</b>",
    "?url=ftp://example.com",
    "?url=not a url",
    "?url=https://user:pass@example.com",
  ])("ignores %j", (search) => {
    expect(prefillUrlFromQuery(search)).toBeNull();
  });

  it("ignores an over-long value", () => {
    expect(prefillUrlFromQuery(`?url=https://example.com/${"a".repeat(2100)}`)).toBeNull();
  });
});
