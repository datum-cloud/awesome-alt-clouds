import type { APIRoute } from "astro";
import { adminLogins, authMode, callbackUrl } from "../../lib/admin/guard";
import {
  SESSION_TTL_SECONDS,
  STATE_COOKIE,
  clearStateCookieHeader,
  getCookie,
  safeEqual,
  sessionCookieHeader,
  sessionSecret,
  signSession,
} from "../../lib/admin/session";

export const prerender = false;

const GITHUB_TIMEOUT_MS = 8000;

function text(status: number, msg: string, url: URL): Response {
  const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
  headers.append("Set-Cookie", clearStateCookieHeader(url));
  return new Response(`${msg}\n`, { status, headers });
}

/** Exchange the code, then read the login. Returns null on any failure (fail closed); never logs the token. */
async function githubLogin(code: string): Promise<string | null> {
  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: process.env.GITHUB_OAUTH_CLIENT_ID,
        client_secret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
        code,
        redirect_uri: callbackUrl(),
      }),
    });
    if (!tokenRes.ok) return null;
    const token = ((await tokenRes.json()) as { access_token?: unknown }).access_token;
    if (typeof token !== "string" || !token) return null;
    const userRes = await fetch("https://api.github.com/user", {
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "alt-cloud-admin",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!userRes.ok) return null;
    const login = ((await userRes.json()) as { login?: unknown }).login;
    return typeof login === "string" && login ? login : null;
  } catch {
    return null;
  }
}

export const GET: APIRoute = async ({ request, url }) => {
  if (authMode() !== "oauth" || !sessionSecret() || !process.env.GITHUB_OAUTH_CLIENT_SECRET) {
    return text(503, "Admin login is not available", url);
  }
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const expected = getCookie(request.headers.get("cookie"), STATE_COOKIE) ?? "";
  if (!state || !expected || !safeEqual(state, expected) || !code) {
    return text(400, "Invalid login state", url);
  }
  const login = await githubLogin(code);
  if (!login) return text(502, "Could not verify your GitHub account", url);
  if (!adminLogins().includes(login.toLowerCase())) return text(403, "Forbidden", url);

  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const headers = new Headers({ Location: "/awesome/" }); // fixed: never a user-supplied target
  headers.append("Set-Cookie", sessionCookieHeader(signSession({ login, exp }), url));
  headers.append("Set-Cookie", clearStateCookieHeader(url));
  return new Response(null, { status: 302, headers });
};
