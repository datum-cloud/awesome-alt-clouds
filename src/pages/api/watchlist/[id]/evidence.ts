import type { APIRoute } from "astro";
import { TooLarge, readCappedText } from "../../../../lib/intake/body";
import { clientIp, rateLimit, verifyTurnstile } from "../../../../lib/intake/guard";
import { OpenEvidenceLimitReached, addEvidence } from "../../../../lib/intake/repo";
import { hashIp } from "../../../../lib/intake/tokens";
import { getDb } from "../../../../lib/db";
import { cleanFreeText, cleanReadmeUrl } from "../../../../lib/readme-text";

export const prerender = false;

const MAX_BODY_BYTES = 64 * 1024;
const EVIDENCE_PER_HOUR = 10;
const MAX_OPEN_PER_ROW = 20;
const NOTE_MAX = 1000;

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

/** POST { note, evidenceUrl?, turnstileToken, website? }: same-origin only (no CORS headers). */
export const POST: APIRoute = async ({ request, params, clientAddress }) => {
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
  if (typeof body.website === "string" && body.website.trim() !== "")
    return json(201, { ok: true });

  const id = /^[1-9]\d{0,14}$/.test(params.id ?? "") ? Number(params.id) : null;
  if (id === null) return json(404, { error: "Not found" });

  if (typeof body.note !== "string") return bad("Describe the evidence", "note");
  const note = cleanFreeText("note", body.note, NOTE_MAX);
  if (!note.ok) return bad(note.error, "note");
  if (note.value === null) return bad("Describe the evidence", "note");
  let evidenceUrl: string | null = null;
  if (body.evidenceUrl !== undefined && body.evidenceUrl !== null && body.evidenceUrl !== "") {
    const checked = cleanReadmeUrl(body.evidenceUrl);
    if (!checked.ok) return bad(`Evidence link: ${checked.error}`, "evidenceUrl");
    evidenceUrl = checked.value;
  }

  try {
    const ip = clientIp(request, clientAddress);
    const token = typeof body.turnstileToken === "string" ? body.turnstileToken : "";
    if (!token) return bad("Complete the verification", "turnstileToken");
    if (!(await verifyTurnstile(token, ip)))
      return bad("Verification failed, try again", "turnstileToken");

    const ipHash = hashIp(ip); // throws when IP_HASH_SALT is unset -> generic 500 below
    if (!(await rateLimit(`evidence:${ipHash}`, EVIDENCE_PER_HOUR, 60))) {
      return json(429, { error: "Too many requests, try again later" });
    }

    const db = await getDb();
    const { rows } = await db.execute({ sql: "SELECT id FROM watchlist WHERE id = ?", args: [id] });
    if (!rows.length) return json(404, { error: "Not found" });

    try {
      await addEvidence({
        watchlistId: id,
        evidenceUrl,
        note: note.value,
        ipHash,
        maxOpen: MAX_OPEN_PER_ROW,
      });
    } catch (e) {
      if (e instanceof OpenEvidenceLimitReached) {
        return json(409, { error: "This candidate already has evidence waiting for review" });
      }
      throw e;
    }
    return json(201, { ok: true });
  } catch (e) {
    console.error(
      "POST /api/watchlist/[id]/evidence failed",
      e instanceof Error ? e.message : "unknown"
    );
    return json(500, { error: "Something went wrong, try again later" });
  }
};
