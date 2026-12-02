import type { APIRoute } from "astro";
import { evaluateNow, recoverApproving } from "../../../../lib/admin/evaluate";
import { requireAdmin } from "../../../../lib/admin/guard";
import {
  approve,
  loadSubmission,
  reevaluate,
  reject,
  watchlist,
  type Result,
} from "../../../../lib/admin/submissions";
import { setCloudHidden } from "../../../../lib/admin/visibility";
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

/**
 * POST { action: "approve" | "reject" | "watchlist" | "reevaluate" | "evaluate" | "recover" | "unpublish" | "publish", overrides?, reason?, ... }.
 * POST routes must live under /api/awesome/* (compute/server.js only passes POST for /api/*).
 */
export const POST: APIRoute = async ({ request, params }) => {
  const admin = requireAdmin({ request });
  if (admin instanceof Response) return admin;

  const id = /^[1-9]\d{0,14}$/.test(params.id ?? "") ? Number(params.id) : null;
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
  if (
    typeof action !== "string" ||
    ![
      "approve",
      "reject",
      "watchlist",
      "reevaluate",
      "evaluate",
      "recover",
      "unpublish",
      "publish",
    ].includes(action)
  ) {
    return json(400, { error: "Unknown action", field: "action" });
  }

  try {
    const row = await loadSubmission(id);
    if (!row) return json(404, { error: "Not found" });
    switch (action) {
      case "approve":
        return respond(await approve(row, admin.login, body.overrides));
      case "reject":
        return respond(await reject(row, admin.login, body.reason));
      case "watchlist":
        return respond(
          await watchlist(row, admin.login, {
            reason: body.reason,
            criteriaNeed: body.criteriaNeed,
          })
        );
      case "evaluate":
        return respond(await evaluateNow("submissions", id, admin.login));
      case "unpublish":
      case "publish":
        return respond(await setCloudHidden(id, action === "unpublish", admin.login));
      case "recover":
        return respond(await recoverApproving("submissions", id, admin.login));
      default:
        return respond(await reevaluate(row, admin.login));
    }
  } catch (e) {
    console.error(
      "POST /api/awesome/submissions failed",
      e instanceof Error ? e.message : "unknown"
    );
    return json(500, { error: "Something went wrong, try again later" });
  }
};
