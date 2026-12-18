import type { APIRoute } from "astro";
import { deleteCloud } from "../../../../../lib/admin/delete-cloud";
import { requireAdmin } from "../../../../../lib/admin/guard";
import { TooLarge, readCappedText } from "../../../../../lib/intake/body";

export const prerender = false;

const MAX_BODY_BYTES = 1024;
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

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
 * POST { confirm: <slug>, cloudUpdatedAt }. Deletes the cloud permanently (row, tags, profile,
 * provider updates, closed graduation requests) and dispatches `data-changed`; see
 * src/lib/admin/delete-cloud.ts. 400 without the typed slug, 409 when the cloud changed
 * meanwhile or has an open graduation request.
 */
export const POST: APIRoute = async ({ request, params }) => {
  const admin = requireAdmin({ request });
  if (admin instanceof Response) return admin;
  const slug = params.slug ?? "";
  if (!SLUG.test(slug)) return json(404, { error: "Not found" });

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

  try {
    const result = await deleteCloud(slug, body, admin.login);
    return json(result.status, result.body);
  } catch (e) {
    console.error(
      "POST /api/admin/profiles/delete failed",
      e instanceof Error ? e.message : "unknown"
    );
    return json(500, { error: "Something went wrong, try again later" });
  }
};
