import { describe, expect, it } from "vitest";
import { pageCount, pageList } from "./paging";

describe("admin paging", () => {
  it("pageCount", () => {
    expect(pageCount(0, 50)).toBe(1);
    expect(pageCount(50, 50)).toBe(1);
    expect(pageCount(51, 50)).toBe(2);
  });

  it("pageList keeps first, last and a window around the current page", () => {
    expect(pageList(1, 1)).toEqual([1]);
    expect(pageList(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageList(6, 20)).toEqual([1, "…", 4, 5, 6, 7, 8, "…", 20]);
    expect(pageList(1, 20)).toEqual([1, 2, 3, "…", 20]);
    expect(pageList(20, 20)).toEqual([1, "…", 18, 19, 20]);
    // a single missing page is shown, not replaced by an ellipsis
    expect(pageList(5, 20)).toEqual([1, 2, 3, 4, 5, 6, 7, "…", 20]);
  });
});
