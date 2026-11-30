import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  readSession,
  safeEqual,
  sessionCookieHeader,
  signSession,
} from "./session";

const SECRET = "x".repeat(40);
const now = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("session", () => {
  it("round-trips a signed session", () => {
    const c = signSession({ login: "octo", exp: now() + 60 });
    expect(readSession(c)).toEqual({ login: "octo" });
  });
  it("readSession rejects tampered signature", () => {
    const c = signSession({ login: "octo", exp: now() + 60 });
    const [p, s] = c.split(".");
    const flipped = s.slice(0, -2) + (s.endsWith("AA") ? "BB" : "AA");
    expect(readSession(`${p}.${flipped}`)).toBeNull();
    expect(readSession(`${p}.`)).toBeNull();
    expect(readSession(`${p}.${s}.extra`)).toBeNull();
  });
  it("readSession rejects a tampered payload", () => {
    const c = signSession({ login: "octo", exp: now() + 60 });
    const [, s] = c.split(".");
    const evil = Buffer.from(JSON.stringify({ login: "admin", exp: now() + 60 })).toString(
      "base64url"
    );
    expect(readSession(`${evil}.${s}`)).toBeNull();
  });
  it("readSession rejects expired", () => {
    expect(readSession(signSession({ login: "octo", exp: now() - 1 }))).toBeNull();
  });
  it("rejects malformed input without throwing", () => {
    for (const v of [
      undefined,
      "",
      "abc",
      ".",
      "..",
      "%%%.%%%",
      "a.b",
      "\u0000.x",
      "x".repeat(10000),
    ]) {
      expect(readSession(v)).toBeNull();
    }
  });
  it("rejects a payload that is validly signed but malformed", () => {
    const bad = signSession({ login: 5 as unknown as string, exp: now() + 60 });
    expect(readSession(bad)).toBeNull();
    expect(readSession(signSession({ login: "", exp: now() + 60 }))).toBeNull();
    expect(readSession(signSession({ login: "a", exp: "9" as unknown as number }))).toBeNull();
  });
  it("a session signed with another secret is rejected", () => {
    const c = signSession({ login: "octo", exp: now() + 60 });
    vi.stubEnv("SESSION_SECRET", "y".repeat(40));
    expect(readSession(c)).toBeNull();
  });
  it("fails closed without a secret or with a short one", () => {
    const c = signSession({ login: "octo", exp: now() + 60 });
    vi.stubEnv("SESSION_SECRET", "");
    expect(readSession(c)).toBeNull();
    expect(() => signSession({ login: "a", exp: now() + 60 })).toThrow();
    vi.stubEnv("SESSION_SECRET", "short".repeat(5)); // 25 bytes
    expect(readSession(c)).toBeNull();
    expect(() => signSession({ login: "a", exp: now() + 60 })).toThrow();
  });
  it("safeEqual handles unequal lengths without throwing", () => {
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("", "")).toBe(true);
  });
  it("cookie attributes", () => {
    const h = sessionCookieHeader("v", new URL("https://www.alt-cloud.org/awesome/"));
    expect(h).toContain(`${SESSION_COOKIE}=v`);
    for (const a of [
      "HttpOnly",
      "Secure",
      "SameSite=Lax",
      "Path=/",
      `Max-Age=${SESSION_TTL_SECONDS}`,
    ])
      expect(h).toContain(a);
  });
  it("Secure is dropped only for plain http on localhost in local dev", () => {
    vi.stubEnv("DATA_ENV", "local");
    expect(sessionCookieHeader("v", new URL("http://localhost:4321/"))).not.toContain("Secure");
    expect(sessionCookieHeader("v", new URL("http://evil.example/"))).toContain("Secure");
    vi.stubEnv("DATA_ENV", "production");
    expect(sessionCookieHeader("v", new URL("http://localhost:4321/"))).toContain("Secure");
  });
});
