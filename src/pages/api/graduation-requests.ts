import type { APIRoute } from "astro";
import { TooLarge, readCappedText } from "../../lib/intake/body";
import { dispatch } from "../../lib/intake/dispatch";
import { corsHeaders, extensionOrigin } from "../../lib/intake/extension";
import { clientIp, rateLimit, verifyTurnstile } from "../../lib/intake/guard";
import { OpenLimitReached, createGraduationRequest } from "../../lib/intake/repo";
import { hashIp, newToken } from "../../lib/intake/tokens";
import { getDb } from "../../lib/db";
import { cleanFreeText, cleanReadmeUrl } from "../../lib/readme-text";
import { absoluteUrl } from "../../lib/site-urls";

export const prerender = false;

const MAX_BODY_BYTES = 64 * 1024;
const REQUESTS_PER_HOUR = 5;
const MAX_OPEN_PER_CLOUD = 3;
// Requests that skip Turnstile (an allowed extension Origin is trivially forgeable by a non-
// browser client) share ONE global bucket: at most 30 per hour across all clients, so a forged
// Origin from rotating addresses cannot fill the open-request cap on every unverified cloud or
// spam the LLM evaluation queue. Browser-form requests (Turnstile) are not counted here.
const EXTENSION_GLOBAL_PER_HOUR = 30;
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

function json(status: number, body: unknown, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      ...corsHeaders(origin),
    },
  });
}
const statusUrl = (token: string) => absoluteUrl(`graduate/status/${token}`);

/**
 * CORS preflight. The answer to the extension origin names exactly that origin (never `*`);
 * every other origin gets a bare 204 without a grant, so the browser blocks the request.
 * compute/server.js lets OPTIONS for this one path through to here and does not add its own
 * wildcard header (compute/http.js `isRouteOwnedCors`).
 */
export const OPTIONS: APIRoute = ({ request }) => {
  const origin = extensionOrigin(request);
  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "private, no-store",
      ...corsHeaders(origin),
      ...(origin
        ? {
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "600",
          }
        : {}),
    },
  });
};

/** POST { slug, reason?, evidence?, turnstileToken?, website? } */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  const origin = extensionOrigin(request);
  const reply = (status: number, body: unknown) => json(status, body, origin);
  const bad = (error: string, field?: string) => reply(400, field ? { error, field } : { error });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readCappedText(request, MAX_BODY_BYTES));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bad("Invalid body");
    body = parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof TooLarge) return reply(413, { error: "Request too large" });
    return bad("Invalid JSON");
  }

  // Honeypot: look successful, store nothing.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    const token = newToken();
    return reply(201, { token, statusUrl: statusUrl(token) });
  }

  if (typeof body.slug !== "string" || !SLUG.test(body.slug)) return bad("Invalid slug", "slug");
  const slug = body.slug;
  const reason = cleanFreeText("reason", body.reason);
  if (!reason.ok) return bad(reason.error, "reason");
  let evidence: string | null = null;
  if (body.evidence !== undefined && body.evidence !== null && body.evidence !== "") {
    const checked = cleanReadmeUrl(body.evidence);
    if (!checked.ok) return bad(`Evidence: ${checked.error}`, "evidence");
    evidence = checked.value;
  }

  try {
    const ip = clientIp(request, clientAddress);
    if (!origin) {
      // Only an allowed extension origin skips the bot check; everyone else needs Turnstile.
      const token = typeof body.turnstileToken === "string" ? body.turnstileToken : "";
      if (!token) return bad("Complete the verification", "turnstileToken");
      if (!(await verifyTurnstile(token, ip)))
        return bad("Verification failed, try again", "turnstileToken");
    }

    const ipHash = hashIp(ip); // throws when IP_HASH_SALT is unset -> generic 500 below
    if (!(await rateLimit(`graduate:${ipHash}`, REQUESTS_PER_HOUR, 60))) {
      return reply(429, { error: "Too many requests, try again later" });
    }
    if (origin && !(await rateLimit("graduate:extension:global", EXTENSION_GLOBAL_PER_HOUR, 60))) {
      return reply(429, { error: "Too many requests, try again later" });
    }

    // One generic 404 for "no such slug" and "not Emerging & Unverified".
    const db = await getDb();
    const { rows } = await db.execute({
      sql: "SELECT id FROM clouds WHERE slug = ? AND unverified = 1 AND hidden = 0",
      args: [slug],
    });
    if (!rows.length) return reply(404, { error: "Not found" });

    let created;
    try {
      created = await createGraduationRequest({
        cloudId: Number(rows[0].id),
        reason: reason.value,
        evidence,
        source: origin ? "extension" : "form",
        ipHash,
        maxOpen: MAX_OPEN_PER_CLOUD,
      });
    } catch (e) {
      if (e instanceof OpenLimitReached) {
        return reply(409, { error: "This listing already has open graduation requests" });
      }
      throw e;
    }
    // Best effort: a failure leaves the row queued for the sweep.
    try {
      await dispatch("evaluate-graduation", { id: created.id });
    } catch {
      /* dispatch() never throws; belt and braces */
    }
    return reply(201, { token: created.token, statusUrl: statusUrl(created.token) });
  } catch (e) {
    console.error("POST /api/graduation-requests failed", e);
    return reply(500, { error: "Something went wrong, try again later" });
  }
};
