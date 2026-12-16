import type { APIRoute } from "astro";
import { requireAdmin } from "../../../../../lib/admin/guard";
import { regenerateProfile } from "../../../../../lib/admin/regenerate-profile";

export const prerender = false;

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
 * POST (no body). Recreates the profile from the provider's website and puts it back to
 * draft; see src/lib/admin/regenerate-profile.ts. Runs within the profile budget
 * (INTAKE_PROFILE_TIMEOUT_SECONDS, default 35 s), so the request can take that long.
 */
export const POST: APIRoute = async ({ request, params }) => {
  const admin = requireAdmin({ request });
  if (admin instanceof Response) return admin;
  const slug = params.slug ?? "";
  if (!SLUG.test(slug)) return json(404, { error: "Not found" });
  try {
    const result = await regenerateProfile(slug, admin.login);
    return result.ok ? json(200, result) : json(result.status, { error: result.error });
  } catch (e) {
    console.error(
      "POST /api/awesome/profiles/regenerate failed",
      e instanceof Error ? e.message : "unknown"
    );
    return json(500, { error: "Something went wrong, try again later" });
  }
};
