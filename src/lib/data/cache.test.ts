import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_TTL_MS, cached, clearCache } from "./cache";

describe("cached", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns the fresh value within the TTL without reloading", async () => {
    const load = vi.fn().mockResolvedValue("a");
    expect(await cached("k", CACHE_TTL_MS, load)).toBe("a");
    vi.advanceTimersByTime(CACHE_TTL_MS - 1);
    expect(await cached("k", CACHE_TTL_MS, load)).toBe("a");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reloads after the TTL", async () => {
    const load = vi.fn().mockResolvedValueOnce("a").mockResolvedValueOnce("b");
    await cached("k", CACHE_TTL_MS, load);
    vi.advanceTimersByTime(CACHE_TTL_MS + 1);
    expect(await cached("k", CACHE_TTL_MS, load)).toBe("b");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("serves stale cache when query fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await cached("k", CACHE_TTL_MS, async () => "old");
    vi.advanceTimersByTime(CACHE_TTL_MS + 1);
    const result = await cached("k", CACHE_TTL_MS, async () => {
      throw new Error("db down");
    });
    expect(result).toBe("old");
    expect(err).toHaveBeenCalled();
  });

  it("rethrows when no cached value", async () => {
    await expect(
      cached("k", CACHE_TTL_MS, async () => {
        throw new Error("db down");
      })
    ).rejects.toThrow("db down");
  });

  it("does not cache a failed first load", async () => {
    await expect(
      cached("k", CACHE_TTL_MS, async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(await cached("k", CACHE_TTL_MS, async () => "ok")).toBe("ok");
  });

  it("shares one in-flight load between concurrent callers", async () => {
    const load = vi.fn().mockResolvedValue("a");
    const [x, y] = await Promise.all([
      cached("k", CACHE_TTL_MS, load),
      cached("k", CACHE_TTL_MS, load),
    ]);
    expect([x, y]).toEqual(["a", "a"]);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
