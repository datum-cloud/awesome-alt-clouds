import type { APIRoute } from "astro";
import { authMode, callbackUrl } from "../../lib/admin/guard";
import { stateCookieHeader } from "../../lib/admin/session";
import { sessionSecret } from "../../lib/admin/session";
import { newToken } from "../../lib/intake/tokens";

export const prerender = false;

const text = (status: number, msg: string) =>
  new Response(`${msg}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

export const GET: APIRoute = ({ url }) => {
  const mode = authMode();
  if (mode === "preview")
    return new Response(null, { status: 302, headers: { Location: "/awesome/" } });
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID;
  if (
    mode !== "oauth" ||
    !clientId ||
    !process.env.GITHUB_OAUTH_CLIENT_SECRET ||
    !sessionSecret()
  ) {
    return text(503, "Admin login is not available");
  }
  const state = newToken();
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("redirect_uri", callbackUrl());
  authorize.searchParams.set("scope", "read:user");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("allow_signup", "false");
  const headers = new Headers({ Location: authorize.toString() });
  headers.append("Set-Cookie", stateCookieHeader(state, url));
  return new Response(null, { status: 302, headers });
};
