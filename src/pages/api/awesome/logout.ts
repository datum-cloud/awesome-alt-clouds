import type { APIRoute } from "astro";
import { clearSessionCookieHeader } from "../../../lib/admin/session";

export const prerender = false;

/** POST only (compute/server.js passes POST /api/* through). The middleware already checked auth and Origin. */
export const POST: APIRoute = ({ url }) => {
  const headers = new Headers({ Location: "/awesome/login" });
  headers.append("Set-Cookie", clearSessionCookieHeader(url ?? new URL("https://x.invalid/")));
  return new Response(null, { status: 303, headers });
};
