import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  TX_TTL_SECONDS,
  readLoginTx,
  readSession,
  safeEqual,
  sessionCookieHeader,
  signLoginTx,
  signSession,
  txCookieHeader,
} from "./session";

const SECRET = "x".repeat(40);
const now = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("session", () => {
  it("round-trips a signed session", () => {
    const c = signSession({ sub: "jc-1", email: "octo@datum.net", exp: now() + 60 });
    expect(readSession(c)).toEqual({ sub: "jc-1", email: "octo@datum.net" });
  });
  it("readSession rejects tampered signature", () => {
    const c = signSession({ sub: "jc-1", email: "octo@datum.net", exp: now() + 60 });
    const [p, s] = c.split(".");
    const flipped = s.slice(0, -2) + (s.endsWith("AA") ? "BB" : "AA");
    expect(readSession(`${p}.${flipped}`)).toBeNull();
    expect(readSession(`${p}.`)).toBeNull();
    expect(readSession(`${p}.${s}.extra`)).toBeNull();
  });
  it("readSession rejects a tampered payload", () => {
    const c = signSession({ sub: "jc-1", email: "octo@datum.net", exp: now() + 60 });
    const [, s] = c.split(".");
    const evil = Buffer.from(
      JSON.stringify({ sub: "x", email: "admin@datum.net", exp: now() + 60 })
    ).toString("base64url");
    expect(readSession(`${evil}.${s}`)).toBeNull();
  });
  it("readSession rejects expired", () => {
    expect(
      readSession(signSession({ sub: "jc-1", email: "octo@datum.net", exp: now() - 1 }))
    ).toBeNull();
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
    const bad = signSession({ sub: 5 as unknown as string, email: "a@datum.net", exp: now() + 60 });
    expect(readSession(bad)).toBeNull();
    expect(readSession(signSession({ sub: "", email: "a@datum.net", exp: now() + 60 }))).toBeNull();
    expect(readSession(signSession({ sub: "a", email: "", exp: now() + 60 }))).toBeNull();
    expect(
      readSession(signSession({ sub: "a", email: "a@datum.net", exp: "9" as unknown as number }))
    ).toBeNull();
  });
  it("a session signed with another secret is rejected", () => {
    const c = signSession({ sub: "jc-1", email: "octo@datum.net", exp: now() + 60 });
    vi.stubEnv("SESSION_SECRET", "y".repeat(40));
    expect(readSession(c)).toBeNull();
  });
  it("fails closed without a secret or with a short one", () => {
    const c = signSession({ sub: "jc-1", email: "octo@datum.net", exp: now() + 60 });
    vi.stubEnv("SESSION_SECRET", "");
    expect(readSession(c)).toBeNull();
    expect(() => signSession({ sub: "a", email: "a@datum.net", exp: now() + 60 })).toThrow();
    vi.stubEnv("SESSION_SECRET", "short".repeat(5)); // 25 bytes
    expect(readSession(c)).toBeNull();
    expect(() => signSession({ sub: "a", email: "a@datum.net", exp: now() + 60 })).toThrow();
  });
  it("rejects a pre-OIDC GitHub cookie ({login, exp}) even when correctly signed", () => {
    // The old format: HMAC over the bare payload, no purpose prefix, no sub/email.
    const payload = Buffer.from(JSON.stringify({ login: "octo", exp: now() + 60 })).toString(
      "base64url"
    );
    const sig = createHmac("sha256", SECRET).update(payload).digest("base64url");
    expect(readSession(`${payload}.${sig}`)).toBeNull();
  });
  it("the session lasts 24 hours", () => {
    expect(SESSION_TTL_SECONDS).toBe(86400);
  });
  it("login transaction round-trips and expires after 10 minutes", () => {
    const tx = { state: "s", nonce: "n", verifier: "v" };
    const c = signLoginTx(tx);
    expect(readLoginTx(c)).toEqual(tx);
    vi.useFakeTimers({ now: Date.now() + (TX_TTL_SECONDS + 1) * 1000 });
    try {
      expect(readLoginTx(c)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it("a transaction cookie is never accepted as a session, nor the reverse", () => {
    const tx = signLoginTx({ state: "s", nonce: "n", verifier: "v" });
    expect(readSession(tx)).toBeNull();
    const session = signSession({ sub: "jc-1", email: "octo@datum.net", exp: now() + 60 });
    expect(readLoginTx(session)).toBeNull();
  });
  it("transaction cookie is scoped to the callback path", () => {
    const h = txCookieHeader("v", new URL("https://www.alt-cloud.org/awesome/login"));
    for (const a of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/awesome/callback", "Max-Age=600"])
      expect(h).toContain(a);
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
