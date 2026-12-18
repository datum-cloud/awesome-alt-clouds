/** The `?q=` search box on the admin lists: plain substring match through SQL `LIKE`. */

export const QUERY_MAX = 100;

/** Trimmed, capped search text, or null for no filter. */
export function parseQuery(raw: string | null | undefined): string | null {
  const q = (raw ?? "").trim().slice(0, QUERY_MAX).trim();
  return q || null;
}

/** `%q%` with `\`, `%` and `_` escaped; use with `LIKE ? ESCAPE '\'`. */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A submission id typed as `123` or `#123`, else null. */
export function idFromQuery(q: string): number | null {
  const m = /^#?([1-9]\d{0,14})$/.exec(q);
  return m ? Number(m[1]) : null;
}
