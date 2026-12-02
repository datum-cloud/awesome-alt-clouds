import type { APIRoute } from "astro";
import { createAltchaChallenge } from "../../lib/intake/altcha";

export const prerender = false;

const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "private, no-store",
};

/** GET: a fresh signed ALTCHA challenge for the public forms' widget. */
export const GET: APIRoute = async () => {
  try {
    return new Response(JSON.stringify(await createAltchaChallenge()), { status: 200, headers });
  } catch (e) {
    console.error("GET /api/altcha failed", e instanceof Error ? e.message : "unknown");
    return new Response(JSON.stringify({ error: "Verification is unavailable" }), {
      status: 503,
      headers,
    });
  }
};
