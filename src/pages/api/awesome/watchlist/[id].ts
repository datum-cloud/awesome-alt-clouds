import type { APIRoute } from "astro";
import { requireAdmin } from "../../../../lib/admin/guard";
import { loadWatchlistRow, promote, reviewEvidence } from "../../../../lib/admin/watchlist";
import type { Result } from "../../../../lib/admin/submissions";
import { TooLarge, readCappedText } from "../../../../lib/intake/body";

export const prerender = false;

const MAX_BODY_BYTES = 16 * 1024;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}
const respond = (r: Result) => json(r.status, r.body);
const ID = /^[1-9]\d{0,14}$/;

/** POST { action: "accept" | "dismiss", evidenceId } | { action: "promote" }; `[id]` is the watchlist row. */
export const POST: APIRoute = async ({ request, params }) => {
  const admin = requireAdmin({ request });
  if (admin instanceof Response) return admin;

  const id = ID.test(params.id ?? "") ? Number(params.id) : null;
  if (id === null) return json(404, { error: "Not found" });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readCappedText(request, MAX_BODY_BYTES));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json(400, { error: "Invalid body" });
    }
    body = parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof TooLarge) return json(413, { error: "Request too large" });
    return json(400, { error: "Invalid JSON" });
  }
  const action = body.action;
  if (action !== "accept" && action !== "dismiss" && action !== "promote") {
    return json(400, { error: "Unknown action", field: "action" });
  }

  try {
    const row = await loadWatchlistRow(id);
    if (!row) return json(404, { error: "Not found" });
    if (action === "promote") return respond(await promote(row, admin.login));
    const evidenceId =
      typeof body.evidenceId === "number" ? String(body.evidenceId) : body.evidenceId;
    if (typeof evidenceId !== "string") {
      return json(400, { error: "evidenceId is required", field: "evidenceId" });
    }
    if (!ID.test(evidenceId))
      return json(400, { error: "Invalid evidenceId", field: "evidenceId" });
    return respond(await reviewEvidence(id, Number(evidenceId), action, admin.login));
  } catch (e) {
    console.error("POST /api/awesome/watchlist failed", e instanceof Error ? e.message : "unknown");
    return json(500, { error: "Something went wrong, try again later" });
  }
};
