import { createHash } from "node:crypto";
import { assertAdminSiteOrigin } from "../db-guard";
import { absoluteUrl } from "../site-urls";
import { emailDomains, emailInDomains } from "./oidc";
import {
  SESSION_COOKIE,
  SIGNED_OUT_COOKIE,
  getCookie,
  readSession,
  safeEqual,
  sessionSecret,
} from "./session";

export type AdminContext = { request: Request };
/** `login` is the audit actor: the JumpCloud email, or `preview:<user>` on previews. */
export type Admin = { login: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const OPEN_PATHS = new Set(["/awesome/login", "/awesome/callback", "/awesome/signed-out"]);
export const SIGNED_OUT_PATH = "/awesome/signed-out";

/**
 * The site origin from server config, never from the request's Host. An
 * ADMIN_SITE_ORIGIN override (validated by assertAdminSiteOrigin) is ignored in
 * production unless it equals the configured site. Throws on an invalid override.
 */
export function siteOrigin(): string {
  const configured = new URL(absoluteUrl("/")).origin;
  const dataEnv = process.env.DATA_ENV;
  const override = assertAdminSiteOrigin(process.env.ADMIN_SITE_ORIGIN, dataEnv);
  if (!override) return configured;
  if ((dataEnv ?? "").trim().toLowerCase() === "production") return configured;
  return override;
}

/** The redirect_uri sent to JumpCloud: built from server config only. */
export function callbackUrl(): string {
  return `${siteOrigin()}/awesome/callback`;
}

export type AuthMode = "oidc" | "preview" | "refused";

/**
 * Unset or `oidc`: JumpCloud login. `preview` is honoured only with DATA_ENV=preview.
 * Anything else, including the retired `oauth` (GitHub), refuses (fail closed).
 */
export function authMode(): AuthMode {
  const mode = (process.env.ADMIN_AUTH_MODE ?? "").trim().toLowerCase();
  if (mode === "" || mode === "oidc") return "oidc";
  if (mode === "preview") {
    return (process.env.DATA_ENV ?? "").trim().toLowerCase() === "preview" ? "preview" : "refused";
  }
  return "refused";
}

/** Canonical form of a path for prefix matching: decoded, lower-cased, dot-segments resolved. */
function normalize(pathname: string, resolveDots = true): string | null {
  let p: string;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  p = p.toLowerCase().replace(/\\/g, "/");
  if (!resolveDots) return `/${p.split("/").filter(Boolean).join("/")}`;
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "..") out.pop();
    else if (seg !== "" && seg !== ".") out.push(seg);
  }
  return `/${out.join("/")}`;
}

/**
 * "open": exactly /awesome/login or /awesome/callback as written (no decoding,
 * no trailing slash, no case folding). "protected": anything that normalises
 * into /awesome or /api/awesome. Everything unmatched under those is protected.
 */
export function classifyPath(pathname: string): "public" | "open" | "protected" {
  if (OPEN_PATHS.has(pathname)) return "open";
  const re = /^\/(api\/)?awesome(\/|$)/;
  const resolved = normalize(pathname);
  const literal = normalize(pathname, false);
  if (resolved === null || literal === null) return "protected";
  // Conservative: a hit on either the literal or the dot-resolved spelling protects.
  return re.test(resolved) || re.test(literal) ? "protected" : "public";
}

const isApi = (pathname: string) => /^\/api\//.test(normalize(pathname) ?? "/api/");

function deny(status: number, message: string): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** Sent with a preview 401 so the browser asks for the Basic credentials. */
const PREVIEW_CHALLENGE = 'Basic realm="alt-cloud preview admin", charset="UTF-8"';

/**
 * The SHA-256 (hex) of the preview's `user:password`, from
 * ADMIN_PREVIEW_CREDENTIALS_SHA256, or null when unset or malformed. The console
 * checks the password itself, so it stays closed even if the Basic Auth in front
 * of the preview is removed (that proxy forwards the header it checked).
 */
function previewCredentialsHash(): string | null {
  const v = (process.env.ADMIN_PREVIEW_CREDENTIALS_SHA256 ?? "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(v) ? v : null;
}

/**
 * `preview:<user>` from `Authorization: Basic` whose `user:password` hashes to
 * `expected`, or null. No other header is trusted.
 */
function previewActor(request: Request, expected: string): Admin | null {
  const header = request.headers.get("authorization") ?? "";
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!m) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(m[1], "base64").toString("utf8");
  } catch {
    return null;
  }
  const user = decoded.split(":", 1)[0];
  // eslint-disable-next-line no-control-regex
  if (!user || user.length > 100 || /[\u0000-\u001f\u007f]/.test(user)) return null;
  if (!safeEqual(createHash("sha256").update(decoded, "utf8").digest("hex"), expected)) return null;
  return { login: `preview:${user}` };
}

/**
 * Authenticate an /awesome/* or /api/awesome/* request. Returns the admin, or a
 * Response to send: 302 to login (pages) / 401 (api), 403 (not allowlisted or bad
 * Origin on a state-changing request), 503 (auth misconfigured: fail closed).
 */
export function requireAdmin(context: AdminContext): Admin | Response {
  const { request } = context;
  const pathname = new URL(request.url).pathname;
  const mode = authMode();
  if (mode === "refused") return deny(503, "Admin auth is not available");
  try {
    siteOrigin();
  } catch {
    return deny(503, "Admin auth is not available");
  }

  let admin: Admin;
  if (mode === "preview") {
    const expected = previewCredentialsHash();
    if (!expected) return deny(503, "Admin auth is not available");
    // Signed out on this browser: the cached Basic credentials are ignored until /awesome/login.
    if (getCookie(request.headers.get("cookie"), SIGNED_OUT_COOKIE) === "1") {
      return isApi(pathname)
        ? deny(401, "Unauthorized")
        : new Response(null, { status: 302, headers: { Location: SIGNED_OUT_PATH } });
    }
    const actor = previewActor(request, expected);
    if (!actor) {
      const res = deny(401, "Unauthorized");
      res.headers.set("WWW-Authenticate", PREVIEW_CHALLENGE);
      return res;
    }
    admin = actor;
  } else {
    if (!sessionSecret()) return deny(503, "Admin auth is not available");
    const session = readSession(getCookie(request.headers.get("cookie"), SESSION_COOKIE));
    if (!session) {
      return isApi(pathname)
        ? deny(401, "Unauthorized")
        : new Response(null, { status: 302, headers: { Location: "/awesome/login" } });
    }
    // Re-checked on every request, so narrowing ADMIN_EMAIL_DOMAINS takes effect on redeploy.
    if (!emailInDomains(session.email, emailDomains())) return deny(403, "Forbidden");
    admin = { login: session.email };
  }

  if (!SAFE_METHODS.has(request.method.toUpperCase())) {
    if (request.headers.get("origin") !== siteOrigin()) return deny(403, "Forbidden");
  }
  return admin;
}

function withAdminHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.delete("Access-Control-Allow-Origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Middleware body (src/middleware.ts): auth for the admin prefixes plus the no-store/noindex headers on every response there. */
export async function handleAdminRequest(
  context: { request: Request; url: URL; locals: Record<string, unknown> },
  next: () => Promise<Response>
): Promise<Response> {
  const kind = classifyPath(context.url.pathname);
  if (kind === "public") return next();
  try {
    if (kind === "protected") {
      const admin = requireAdmin({ request: context.request });
      if (admin instanceof Response) return withAdminHeaders(admin);
      context.locals.admin = admin;
    }
    return withAdminHeaders(await next());
  } catch (e) {
    console.error("admin middleware error", e instanceof Error ? e.message : "unknown");
    return withAdminHeaders(deny(500, "Internal Server Error"));
  }
}
