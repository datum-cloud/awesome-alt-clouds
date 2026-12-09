import type { APIRoute } from "astro";
import { authMode, callbackUrl } from "../../lib/admin/guard";
import { OidcLoginError, authorizeClaims, completeLogin, oidcConfig } from "../../lib/admin/oidc";
import {
  SESSION_TTL_SECONDS,
  TX_COOKIE,
  clearTxCookieHeader,
  getCookie,
  readLoginTx,
  sessionCookieHeader,
  sessionSecret,
  signSession,
} from "../../lib/admin/session";

export const prerender = false;

/**
 * Plain-text error. A 400 (missing transaction, wrong or missing `state`) leaves the
 * transaction cookie alone: anyone can make a browser open a forged callback URL,
 * and that must not cancel the user's own login in progress. Every other error
 * means the transaction was used, so it is cleared.
 */
function text(status: number, msg: string, url: URL): Response {
  const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
  if (status !== 400) headers.append("Set-Cookie", clearTxCookieHeader(url));
  return new Response(`${msg}\n`, { status, headers });
}

/** One line per outcome: the subject and a reason code, never a code or token. */
const log = (outcome: string, sub = "-") => console.warn(`[admin-login] ${outcome} sub=${sub}`);

export const GET: APIRoute = async ({ request, url }) => {
  const cfg = oidcConfig();
  if (authMode() !== "oidc" || !cfg || !sessionSecret()) {
    return text(503, "Admin login is not available", url);
  }
  const tx = readLoginTx(getCookie(request.headers.get("cookie"), TX_COOKIE));
  if (!tx || !url.searchParams.get("state")) {
    log("refused:state");
    return text(400, "Invalid login state", url);
  }

  let claims: Record<string, unknown>;
  try {
    claims = await completeLogin(cfg, url, tx, callbackUrl());
  } catch (e) {
    if (!(e instanceof OidcLoginError)) throw e;
    log(`refused:${e.kind}`);
    return e.kind === "state"
      ? text(400, "Invalid login state", url)
      : text(502, "Could not verify your JumpCloud account", url);
  }

  const decision = authorizeClaims(claims, cfg);
  if (!decision.ok) {
    log(`refused:${decision.reason}`, typeof claims.sub === "string" ? claims.sub : "-");
    return text(403, "Forbidden", url);
  }

  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const headers = new Headers({ Location: "/awesome/" }); // fixed: never a user-supplied target
  headers.append(
    "Set-Cookie",
    sessionCookieHeader(signSession({ sub: decision.sub, email: decision.email, exp }), url)
  );
  headers.append("Set-Cookie", clearTxCookieHeader(url));
  log("ok", decision.sub);
  return new Response(null, { status: 302, headers });
};
