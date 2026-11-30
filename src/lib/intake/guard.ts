/** Public-form abuse guards: Turnstile, rate limiting, URL safety (SSRF first line), client IP. */
import { getDb } from "../db";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Fails closed: any error, missing secret or empty token is a rejection. */
export async function verifyTurnstile(token: string, ip: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET; // read at call time
  if (!secret || !token) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip && ip !== "unknown") body.set("remoteip", ip);
    const res = await fetch(SITEVERIFY, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

/**
 * Fixed-window counter in `rate_limits`. Returns true while the caller is within
 * `limit` hits in the current `windowMinutes` window (this call counts as a hit).
 */
export async function rateLimit(
  key: string,
  limit: number,
  windowMinutes: number
): Promise<boolean> {
  const windowMs = windowMinutes * 60_000;
  const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const db = await getDb();
  const res = await db.execute({
    sql:
      "INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)" +
      " ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1 RETURNING count",
    args: [key, windowStart],
  });
  return Number(res.rows[0].count) <= limit;
}

const MAX_URL_LENGTH = 2048;
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal"];

export type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/**
 * First line of defense against SSRF (the evaluator fetches submitted URLs). The Python
 * fetcher re-checks the resolved IP. WHATWG URL already canonicalises decimal/hex/octal
 * IPv4 to dotted quads, which the numeric-host test then rejects.
 */
export function checkPublicUrl(raw: string): UrlCheck {
  let input = (raw ?? "").trim();
  if (!input) return { ok: false, reason: "URL is empty" };
  if (input.length > MAX_URL_LENGTH) return { ok: false, reason: "URL is too long" };
  if (!/^[a-z][a-z0-9+.-]*:/i.test(input) || /^[^/]*:\d+(\/|$)/.test(input)) {
    input = `https://${input}`; // bare host, e.g. "example.com" or "example.com:8443"
  }
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return { ok: false, reason: "Not a valid URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, reason: "Only http and https URLs are allowed" };
  }
  if (u.username || u.password)
    return { ok: false, reason: "URLs with credentials are not allowed" };
  if (u.port !== "" && u.port !== "80" && u.port !== "443") {
    return { ok: false, reason: "Custom ports are not allowed" };
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.startsWith("[") || host.includes(":")) {
    return { ok: false, reason: "IP addresses are not allowed" };
  }
  const labels = host.split(".");
  const last = labels[labels.length - 1];
  if (/^(0x[0-9a-f]*|\d+)$/i.test(last)) {
    return { ok: false, reason: "IP addresses are not allowed" };
  }
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "Internal hostnames are not allowed" };
  }
  if (labels.length < 2 || labels.some((l) => !l)) {
    return { ok: false, reason: "Hostname must be a public domain" };
  }
  return { ok: true, url: u.toString() };
}

/**
 * Client IP for rate limiting. Behind the Datum load balancer (Envoy) the proxy appends the
 * address it saw to `x-forwarded-for`, so the RIGHTMOST entry is the one a client cannot
 * forge; earlier entries are client-supplied. Falls back to the socket address.
 */
export function clientIp(request: Request, fallback?: string): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return fallback || "unknown";
}
