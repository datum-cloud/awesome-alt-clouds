import type { APIRoute } from "astro";
import { authMode, callbackUrl, siteOrigin } from "../../lib/admin/guard";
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
export const GET: APIRoute = async ({ request, url }) => {
  const mode = authMode();
  if (mode === "preview") {
    const headers = new Headers({ Location: "/admin/" });
    headers.append("Set-Cookie", clearSignedOutCookieHeader(url));
    return new Response(null, { status: 302, headers });
  }
  const cfg = oidcConfig();
  if (mode !== "oidc" || !cfg || !sessionSecret()) {
    return text(503, "Admin login is not available");
  }
  // The transaction cookie is host-only and the callback is always on the site origin, so a login
  // started on another host (the apex domain, say) would come back without its cookie. Restart it
  // on the canonical origin first. The target is built from server config, never from the request.
  // Compare the Host header, not url.origin: without allowedDomains Astro always reports
  // http://localhost there. `canonical=1` limits this to one restart, so a proxy that rewrites
  // Host cannot turn it into a redirect loop.
  const origin = siteOrigin();
  const host = request.headers.get("host")?.toLowerCase();
  if (host !== new URL(origin).host && !url.searchParams.has("canonical")) {
    return new Response(null, {
      status: 302,
      headers: { Location: `${origin}/admin/login?canonical=1` },
    });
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
