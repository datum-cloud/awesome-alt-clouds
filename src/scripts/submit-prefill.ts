const MAX_LENGTH = 2048;

/**
 * The URL to pre-fill on the submit form, from `?url=<site>` (the browser extension's Suggest
 * button sends the current site's origin). Only a plain http(s) URL without credentials is
 * accepted; anything else returns null and the field stays empty. Never throws.
 */
export function prefillUrlFromQuery(search: string): string | null {
  const raw = new URLSearchParams(search).get("url")?.trim();
  if (!raw || raw.length > MAX_LENGTH) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
