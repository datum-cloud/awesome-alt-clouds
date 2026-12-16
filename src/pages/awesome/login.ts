import type { APIRoute } from "astro";
import { authMode, callbackUrl } from "../../lib/admin/guard";
import { OidcLoginError, beginLogin, oidcConfig } from "../../lib/admin/oidc";
import {
  clearSignedOutCookieHeader,
  sessionSecret,
  signLoginTx,
  txCookieHeader,
} from "../../lib/admin/session";

export const prerender = false;

const text = (status: number, msg: string) =>
  new Response(`${msg}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** Start a JumpCloud login: signed transaction cookie, then 302 to the authorize endpoint. */
export const GET: APIRoute = async ({ url }) => {
  const mode = authMode();
  if (mode === "preview") {
    const headers = new Headers({ Location: "/awesome/" });
    headers.append("Set-Cookie", clearSignedOutCookieHeader(url));
    return new Response(null, { status: 302, headers });
  }
  const cfg = oidcConfig();
  if (mode !== "oidc" || !cfg || !sessionSecret()) {
    return text(503, "Admin login is not available");
  }
  try {
    const { url: authorize, tx } = await beginLogin(cfg, callbackUrl());
    const headers = new Headers({ Location: authorize.toString() });
    headers.append("Set-Cookie", txCookieHeader(signLoginTx(tx), url));
    return new Response(null, { status: 302, headers });
  } catch (e) {
    if (e instanceof OidcLoginError) {
      console.warn(`[admin-login] start failed: ${e.message}`);
      return text(502, "Could not reach JumpCloud");
    }
    throw e;
  }
};
