import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb } from "../data/test-db";
import { checkPublicUrl, clientIp, rateLimit, verifyTurnstile } from "./guard";

describe("checkPublicUrl", () => {
  it.each([
    "http://localhost",
    "http://127.0.0.1",
    "http://[::1]",
    "http://2130706433",
    "http://0x7f000001",
    "http://0177.0.0.1",
    "http://169.254.169.254",
    "http://10.0.0.1/",
    "ftp://x.com",
    "javascript:alert(1)",
    "https://user@x.com",
    "https://user:pw@x.com",
    "https://x.internal",
    "https://x.local",
    "https://foo.localhost",
    "https://x.com:8443",
    "https://intranet",
    "https://" + "a".repeat(2050) + ".com",
    "",
    "   ",
  ])("rejects %s", (raw) => {
    const r = checkPublicUrl(raw);
    expect(r.ok).toBe(false);
  });

  it("accepts a normal URL", () => {
    expect(checkPublicUrl("https://www.example.com/path")).toEqual({
      ok: true,
      url: "https://www.example.com/path",
    });
  });
  it("accepts explicit default ports and adds https to bare hosts", () => {
    expect(checkPublicUrl("https://example.com:443/")).toMatchObject({ ok: true });
    expect(checkPublicUrl("example.com")).toEqual({ ok: true, url: "https://example.com/" });
  });
});

describe("clientIp", () => {
  it("uses the rightmost x-forwarded-for entry (the one the load balancer appended)", () => {
    const req = new Request("http://x/", { headers: { "x-forwarded-for": "6.6.6.6, 1.2.3.4" } });
    expect(clientIp(req, "9.9.9.9")).toBe("1.2.3.4");
  });
  it("falls back to the socket address", () => {
    expect(clientIp(new Request("http://x/"), "9.9.9.9")).toBe("9.9.9.9");
    expect(clientIp(new Request("http://x/"), undefined)).toBe("unknown");
  });
});

describe("verifyTurnstile", () => {
  const saved = process.env.TURNSTILE_SECRET;
  afterEach(() => {
    vi.unstubAllGlobals();
    if (saved === undefined) delete process.env.TURNSTILE_SECRET;
    else process.env.TURNSTILE_SECRET = saved;
  });

  it("posts the secret, token and ip to siteverify and returns success", async () => {
    process.env.TURNSTILE_SECRET = "sekret";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await verifyTurnstile("tok", "1.2.3.4")).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const body = new URLSearchParams(String(init.body));
    expect(body.get("secret")).toBe("sekret");
    expect(body.get("response")).toBe("tok");
    expect(body.get("remoteip")).toBe("1.2.3.4");
  });
  it("fails closed on success:false, HTTP error, network error, missing secret, empty token", async () => {
    process.env.TURNSTILE_SECRET = "sekret";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ success: false })))
    );
    expect(await verifyTurnstile("tok", "ip")).toBe(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 500 }))
    );
    expect(await verifyTurnstile("tok", "ip")).toBe(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("net");
      })
    );
    expect(await verifyTurnstile("tok", "ip")).toBe(false);
    const never = vi.fn();
    vi.stubGlobal("fetch", never);
    expect(await verifyTurnstile("", "ip")).toBe(false);
    delete process.env.TURNSTILE_SECRET;
    expect(await verifyTurnstile("tok", "ip")).toBe(false);
    expect(never).not.toHaveBeenCalled();
  });
});

describe("rateLimit", () => {
  const saved = process.env.TURSO_DATABASE_URL;
  beforeEach(async () => {
    const t = await createTestDb();
    process.env.TURSO_DATABASE_URL = t.url;
    resetDb();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = saved;
    resetDb();
  });

  it("allows 5 then blocks, per key", async () => {
    for (let i = 0; i < 5; i++) expect(await rateLimit("k1", 5, 60)).toBe(true);
    expect(await rateLimit("k1", 5, 60)).toBe(false);
    expect(await rateLimit("k2", 5, 60)).toBe(true);
  });
});
