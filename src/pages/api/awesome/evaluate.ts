import type { APIRoute } from "astro";
import { evaluateAllQueued } from "../../../lib/admin/evaluate";
import { requireAdmin } from "../../../lib/admin/guard";
import { TooLarge, readCappedText } from "../../../lib/intake/body";

export const prerender = false;

const MAX_BODY_BYTES = 4 * 1024;
const TABLES = ["submissions", "graduation_requests"] as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

/**
 * POST { table: "submissions" | "graduation_requests" }: evaluate the oldest queued rows inside
 * this request ("Evaluate all queued", INTAKE_RUNNER=server only). 200 { results: [...] }.
 */
export const POST: APIRoute = async ({ request }) => {
  const admin = requireAdmin({ request });
  if (admin instanceof Response) return admin;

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
  const table = TABLES.find((t) => t === body.table);
  if (!table) return json(400, { error: "Unknown table", field: "table" });

  try {
    const r = await evaluateAllQueued(table, admin.login);
    return json(r.status, r.body);
  } catch (e) {
    console.error("POST /api/awesome/evaluate failed", e instanceof Error ? e.message : "unknown");
    return json(500, { error: "Something went wrong, try again later" });
  }
};
