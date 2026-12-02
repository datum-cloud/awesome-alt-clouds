import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isPublicIp, safeFetch, UnsafeUrlError } from "./safe-fetch";

const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "tests/fixtures/intake/ip_addresses.json"), "utf8")
) as { ips: { ip: string; public: boolean }[] };

describe("isPublicIp (shared fixture with scripts/lib/fetcher.py)", () => {
  it.each(fixture.ips)("$ip -> public=$public", ({ ip, public: expected }) => {
    expect(isPublicIp(ip)).toBe(expected);
  });
  it("treats an unparseable address as not public", () => {
    expect(isPublicIp("not-an-ip")).toBe(false);
    expect(isPublicIp("999.1.1.1")).toBe(false);
  });
});

const ok = (body = "hello", headers: Record<string, string> = {}) =>
  new Response(body, { status: 200, headers });
const redirect = (to: string, status = 302) =>
  new Response(null, { status, headers: { Location: to } });
const resolveTo = (...addrs: string[]) => vi.fn(async () => addrs);

describe("safeFetch", () => {
  it("fetches a public host and returns status, final url and body", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      ok("page")
    );
    const r = await safeFetch("https://example.com/", {
      lookup: resolveTo("8.8.8.8"),
      fetchImpl,
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe("page");
    expect(r.url).toBe("https://example.com/");
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeDefined();
  });

  it.each([
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://2130706433/",
    "http://0x7f000001/",
    "file:///etc/passwd",
    "ftp://example.com/",
    "https://user:pw@example.com/",
    "https://example.com:8080/",
    "http://localhost/",
  ])("refuses %s before any connection", async (url) => {
    const fetchImpl = vi.fn();
    const lookup = vi.fn();
    await expect(safeFetch(url, { lookup, fetchImpl })).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a host that resolves to a private address", async () => {
    const fetchImpl = vi.fn();
    await expect(
      safeFetch("https://rebind.example.com/", { lookup: resolveTo("127.0.0.1"), fetchImpl })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses when ANY resolved address is private", async () => {
    const fetchImpl = vi.fn();
    await expect(
      safeFetch("https://mixed.example.com/", {
        lookup: resolveTo("8.8.8.8", "10.0.0.1"),
        fetchImpl,
      })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a host that does not resolve", async () => {
    await expect(
      safeFetch("https://nope.example.com/", { lookup: resolveTo(), fetchImpl: vi.fn() })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("accepts a NAT64 address that embeds a public IPv4 (every IPv4-only site on Datum)", async () => {
    const fetchImpl = vi.fn(async () => ok("v4-only site"));
    const r = await safeFetch("https://ipv4only.example.com/", {
      lookup: resolveTo("64:ff9b::808:808"),
      fetchImpl,
    });
    expect(r.body).toBe("v4-only site");
  });

  it("refuses a NAT64 address that embeds a private or loopback IPv4", async () => {
    for (const addr of ["64:ff9b::7f00:1", "64:ff9b::a00:1"]) {
      const fetchImpl = vi.fn();
      await expect(
        safeFetch("https://sneaky.example.com/", { lookup: resolveTo(addr), fetchImpl })
      ).rejects.toBeInstanceOf(UnsafeUrlError);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("re-checks every redirect hop: a redirect to the metadata address is refused", async () => {
    const fetchImpl = vi.fn(async () => redirect("http://169.254.169.254/latest/meta-data/"));
    await expect(
      safeFetch("https://example.com/", { lookup: resolveTo("8.8.8.8"), fetchImpl })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("re-resolves the host of a redirect and refuses a private answer", async () => {
    const lookup = vi.fn(async (host: string) =>
      host === "evil.example.net" ? ["10.0.0.9"] : ["8.8.8.8"]
    );
    const fetchImpl = vi.fn(async () => redirect("https://evil.example.net/"));
    await expect(safeFetch("https://example.com/", { lookup, fetchImpl })).rejects.toBeInstanceOf(
      UnsafeUrlError
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("follows up to 5 redirects and refuses the 6th", async () => {
    let n = 0;
    const chain = (limit: number) =>
      vi.fn(async () => (n++ < limit ? redirect(`https://example.com/${n}`) : ok("end")));
    n = 0;
    const fiveThenOk = chain(5);
    const r = await safeFetch("https://example.com/", {
      lookup: resolveTo("8.8.8.8"),
      fetchImpl: fiveThenOk,
    });
    expect(r.body).toBe("end");
    n = 0;
    await expect(
      safeFetch("https://example.com/", { lookup: resolveTo("8.8.8.8"), fetchImpl: chain(6) })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("resolves a relative Location against the current URL", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirect("/docs/"))
      .mockResolvedValueOnce(ok("docs"));
    const r = await safeFetch("https://example.com/start", {
      lookup: resolveTo("8.8.8.8"),
      fetchImpl,
    });
    expect(r.url).toBe("https://example.com/docs/");
  });

  it("truncates a body larger than maxBytes instead of buffering it whole", async () => {
    const big = "x".repeat(5000);
    const r = await safeFetch("https://example.com/", {
      lookup: resolveTo("8.8.8.8"),
      fetchImpl: vi.fn(async () => ok(big)),
      maxBytes: 1000,
    });
    expect(r.body.length).toBeLessThanOrEqual(1000);
    expect(r.body.length).toBeGreaterThan(0);
  });

  it("does not leak the error of an aborted request as a non-Unsafe error type", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    await expect(
      safeFetch("https://example.com/", { lookup: resolveTo("8.8.8.8"), fetchImpl })
    ).rejects.toThrow(/timed out/);
  });
});
