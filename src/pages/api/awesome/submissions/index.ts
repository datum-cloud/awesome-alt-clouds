import type { APIRoute } from "astro";
import { getPublishableProfiles } from "../../../../lib/data/profiles";
import { findListedDuplicate } from "../../../../lib/intake/duplicates";
import { dispatch } from "../../../../lib/intake/dispatch";
import { TooLarge, readCappedText } from "../../../../lib/intake/body";
import { verifyAltcha } from "../../../../lib/intake/altcha";
import { checkPublicUrl, clientIp, rateLimit } from "../../../../lib/intake/guard";
import { createBatch } from "../../../../lib/intake/repo";
import { hashIp, newToken } from "../../../../lib/intake/tokens";
import { absoluteUrl } from "../../../../lib/site-urls";

export const prerender = false;

const MAX_URLS = 10;
const MAX_NOTES = 2000;
const BATCHES_PER_HOUR = 5;
const MAX_BODY_BYTES = 64 * 1024;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}
const bad = (error: string, field?: string) => json(400, field ? { error, field } : { error });
const statusUrl = (token: string) => absoluteUrl(`awesome/submit/status/${token}`);

export const POST: APIRoute = async ({ request, clientAddress }) => {
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readCappedText(request, MAX_BODY_BYTES));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bad("Invalid body");
    body = parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof TooLarge) return json(413, { error: "Request too large" });
    return bad("Invalid JSON");
  }

  // Honeypot: look successful, store nothing.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    const token = newToken();
    return json(201, { token, statusUrl: statusUrl(token) });
  }

  const urlsIn = body.urls;
  if (!Array.isArray(urlsIn) || urlsIn.length === 0 || urlsIn.some((u) => typeof u !== "string")) {
    return bad("Provide at least one URL", "urls");
  }
  if (urlsIn.length > MAX_URLS) return bad(`At most ${MAX_URLS} URLs per submission`, "urls");
  const notes = body.notes == null || body.notes === "" ? null : body.notes;
  if (notes !== null && (typeof notes !== "string" || notes.length > MAX_NOTES)) {
    return bad(`Notes must be at most ${MAX_NOTES} characters`, "notes");
  }
  const token = typeof body.altcha === "string" ? body.altcha : "";
  if (!token) return bad("Complete the verification", "altcha");

  const urls: string[] = [];
  for (const raw of urlsIn as string[]) {
    const check = checkPublicUrl(raw);
    if (!check.ok) return bad(`${raw.slice(0, 200)}: ${check.reason}`, "urls");
    if (!urls.includes(check.url)) urls.push(check.url);
  }

  try {
    const ip = clientIp(request, clientAddress);
    if (!(await verifyAltcha(token))) return bad("Verification failed, try again", "altcha");

    const ipHash = hashIp(ip); // throws when IP_HASH_SALT is unset -> generic 500 below
    if (!(await rateLimit(`submit:${ipHash}`, BATCHES_PER_HOUR, 60))) {
      return json(429, { error: "Too many submissions, try again later" });
    }

    for (const url of urls) {
      const dup = await findListedDuplicate(url);
      if (dup) {
        let hasProfile = false;
        if (dup.slug) {
          try {
            hasProfile = (await getPublishableProfiles()).some((p) => p.id === dup.slug);
          } catch {
            /* link to the provider instead */
          }
        }
        return json(409, {
          error: "duplicate",
          url,
          cloud: {
            name: dup.name,
            url: dup.url,
            slug: dup.slug,
            listed: dup.slug !== "",
            hasProfile,
          },
        });
      }
    }

    const { batchId, token: statusToken } = await createBatch({
      urls,
      notes,
      source: "form",
      ipHash,
    });
    // Best effort: dispatch() never throws; a failure leaves rows queued for the sweep.
    await dispatch("evaluate-submission", { batch_id: batchId });
    return json(201, { token: statusToken, statusUrl: statusUrl(statusToken) });
  } catch (e) {
    console.error("POST /api/awesome/submissions failed", e);
    return json(500, { error: "Something went wrong, try again later" });
  }
};
