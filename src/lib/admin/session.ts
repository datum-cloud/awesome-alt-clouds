import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "admin_session";
/** Login transaction (state, nonce, PKCE verifier) between /awesome/login and /awesome/callback. */
export const TX_COOKIE = "admin_oidc_tx";
/** Spec (2026-12-08 JumpCloud OIDC): 24 hours. The signed payload carries `exp`, so the server enforces it too. */
export const SESSION_TTL_SECONDS = 24 * 60 * 60;
export const TX_TTL_SECONDS = 10 * 60;
const MAX_COOKIE_LENGTH = 4096;

export interface Session {
  sub: string;
  email: string;
}
export interface LoginTx {
  state: string;
  nonce: string;
  verifier: string;
}

/** SESSION_SECRET (read at call time); null when missing or under 32 bytes: never a default. */
export function sessionSecret(): Buffer | null {
  const s = process.env.SESSION_SECRET;
  if (!s) return null;
  const buf = Buffer.from(s, "utf8");
  return buf.length >= 32 ? buf : null;
}

/** Constant-time string compare; unequal lengths return false without throwing. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/**
 * Each signed blob names its purpose inside the MAC, so a transaction cookie can
 * never be replayed as a session cookie (or the other way round).
 */
function mac(secret: Buffer, purpose: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(`${purpose}.${payload}`).digest();
}

/** `base64url(JSON).base64url(HMAC-SHA256)`. Throws when SESSION_SECRET is unusable. */
function signBlob(purpose: string, data: Record<string, unknown>): string {
  const secret = sessionSecret();
  if (!secret) throw new Error("SESSION_SECRET is missing or shorter than 32 bytes");
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${mac(secret, purpose, payload).toString("base64url")}`;
}

/** The verified, unexpired JSON object behind a signed blob, or null (never throws). */
function readBlob(purpose: string, value: string | undefined): Record<string, unknown> | null {
  try {
    const secret = sessionSecret();
    if (!secret || !value || value.length > MAX_COOKIE_LENGTH) return null;
    const parts = value.split(".");
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const given = Buffer.from(sig, "base64url");
    const expected = mac(secret, purpose, payload);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const data: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof data !== "object" || data === null) return null;
    const exp = (data as { exp?: unknown }).exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) return null;
    if (exp <= Math.floor(Date.now() / 1000)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

export function signSession(data: Session & { exp: number }): string {
  return signBlob("session", { sub: data.sub, email: data.email, exp: data.exp });
}

/** The session behind a cookie value, or null. A pre-OIDC `{login, exp}` cookie has no `sub` and is rejected. */
export function readSession(cookie: string | undefined): Session | null {
  const data = readBlob("session", cookie);
  if (!data || !nonEmpty(data.sub) || !nonEmpty(data.email)) return null;
  return { sub: data.sub, email: data.email };
}

export function signLoginTx(tx: LoginTx): string {
  const exp = Math.floor(Date.now() / 1000) + TX_TTL_SECONDS;
  return signBlob("oidc-tx", { state: tx.state, nonce: tx.nonce, verifier: tx.verifier, exp });
}

export function readLoginTx(cookie: string | undefined): LoginTx | null {
  const data = readBlob("oidc-tx", cookie);
  if (!data || !nonEmpty(data.state) || !nonEmpty(data.nonce) || !nonEmpty(data.verifier)) {
    return null;
  }
  return { state: data.state, nonce: data.nonce, verifier: data.verifier };
}

/** Plain http on localhost is only tolerated when DATA_ENV is local/unset (dev). */
function allowInsecure(url: URL): boolean {
  const env = (process.env.DATA_ENV ?? "").trim().toLowerCase();
  if (env !== "" && env !== "local") return false;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function cookieHeader(name: string, value: string, maxAge: number, url: URL, path: string) {
  const parts = [
    `${name}=${value}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (!allowInsecure(url)) parts.push("Secure");
  return parts.join("; ");
}

export function sessionCookieHeader(value: string, url: URL): string {
  return cookieHeader(SESSION_COOKIE, value, SESSION_TTL_SECONDS, url, "/");
}
export function clearSessionCookieHeader(url: URL): string {
  return cookieHeader(SESSION_COOKIE, "", 0, url, "/");
}
/**
 * Preview only: Basic Auth credentials stay cached in the browser, so logout cannot end them.
 * This marker makes the console treat the browser as signed out until /awesome/login clears it.
 * It can only deny access, never grant it.
 */
export const SIGNED_OUT_COOKIE = "admin_signed_out";
export function signedOutCookieHeader(url: URL): string {
  return cookieHeader(SIGNED_OUT_COOKIE, "1", SESSION_TTL_SECONDS, url, "/");
}
export function clearSignedOutCookieHeader(url: URL): string {
  return cookieHeader(SIGNED_OUT_COOKIE, "", 0, url, "/");
}
export const TX_PATH = "/awesome/callback";
export function txCookieHeader(value: string, url: URL): string {
  return cookieHeader(TX_COOKIE, value, TX_TTL_SECONDS, url, TX_PATH);
}
export function clearTxCookieHeader(url: URL): string {
  return cookieHeader(TX_COOKIE, "", 0, url, TX_PATH);
}

/** Value of cookie `name` in a Cookie request header (exact name match). */
export function getCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}
