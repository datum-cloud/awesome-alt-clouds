import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "admin_session";
export const STATE_COOKIE = "admin_oauth_state";
/** Spec: 7 days. The signed payload carries `exp`, so the server enforces it too. */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const STATE_TTL_SECONDS = 10 * 60;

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

function mac(secret: Buffer, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload).digest();
}

/** `base64url(JSON{login,exp}).base64url(HMAC-SHA256)`. Throws when SESSION_SECRET is unusable. */
export function signSession(data: { login: string; exp: number }): string {
  const secret = sessionSecret();
  if (!secret) throw new Error("SESSION_SECRET is missing or shorter than 32 bytes");
  const payload = Buffer.from(JSON.stringify({ login: data.login, exp: data.exp })).toString(
    "base64url"
  );
  return `${payload}.${mac(secret, payload).toString("base64url")}`;
}

/** The session behind a cookie value, or null (never throws). `exp` is epoch seconds. */
export function readSession(cookie: string | undefined): { login: string } | null {
  try {
    const secret = sessionSecret();
    if (!secret || !cookie || cookie.length > 2048) return null;
    const parts = cookie.split(".");
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const given = Buffer.from(sig, "base64url");
    const expected = mac(secret, payload);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      login?: unknown;
      exp?: unknown;
    };
    if (typeof data.login !== "string" || data.login === "") return null;
    if (typeof data.exp !== "number" || !Number.isFinite(data.exp)) return null;
    if (data.exp <= Math.floor(Date.now() / 1000)) return null;
    return { login: data.login };
  } catch {
    return null;
  }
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
export const STATE_PATH = "/awesome/callback";
export function stateCookieHeader(value: string, url: URL): string {
  return cookieHeader(STATE_COOKIE, value, STATE_TTL_SECONDS, url, STATE_PATH);
}
export function clearStateCookieHeader(url: URL): string {
  return cookieHeader(STATE_COOKIE, "", 0, url, STATE_PATH);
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
