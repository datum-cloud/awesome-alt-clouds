import type { APIRoute } from "astro";

export const prerender = false;

/**
 * Catch-all so unknown admin paths are routed (and therefore pass through
 * src/middleware.ts, which answers 302/401/403 before this 404 is reached).
 */
export const ALL: APIRoute = () =>
  new Response("Not Found\n", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
