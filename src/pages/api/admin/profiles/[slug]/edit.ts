import type { APIRoute } from "astro";
import { saveCloudEdit } from "../../../../../lib/admin/cloud-edit";
import { requireAdmin } from "../../../../../lib/admin/guard";
import { TooLarge, readCappedText } from "../../../../../lib/intake/body";

export const prerender = false;

const MAX_BODY_BYTES = 64 * 1024;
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
 * POST the edit form of /admin/profiles/<slug>/edit: the cloud's name, description, category
 * and tags plus every profile field, with the `cloudUpdatedAt` / `profileUpdatedAt` the form
 * was rendered with. See src/lib/admin/cloud-edit.ts. 400 `{error, field}` on invalid input,
 * 409 when the cloud or profile changed meanwhile.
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
    const result = await saveCloudEdit(slug, body, admin.login);
    return json(result.status, result.body);
  } catch (e) {
    console.error(
      "POST /api/admin/profiles/edit failed",
      e instanceof Error ? e.message : "unknown"
    );
    return json(500, { error: "Something went wrong, try again later" });
  }
};
