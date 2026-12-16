import type { APIRoute } from "astro";
import { SIGNED_OUT_PATH, authMode } from "../../../lib/admin/guard";
import { clearSessionCookieHeader, signedOutCookieHeader } from "../../../lib/admin/session";

export const prerender = false;

/**
 * POST only (compute/server.js passes POST /api/* through). The middleware already checked auth
 * and Origin. Lands on /awesome/signed-out, not /awesome/login: login would send the browser
 * straight back through JumpCloud, whose own SSO session is still open, and sign it in again.
 * A preview also gets the signed-out marker, because its Basic credentials stay cached.
 */
export const POST: APIRoute = ({ url }) => {
  const at = url ?? new URL("https://x.invalid/");
  const headers = new Headers({ Location: SIGNED_OUT_PATH });
  headers.append("Set-Cookie", clearSessionCookieHeader(at));
  if (authMode() === "preview") headers.append("Set-Cookie", signedOutCookieHeader(at));
  return new Response(null, { status: 303, headers });
};
