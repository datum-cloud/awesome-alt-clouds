/**
 * Browser-extension access to the public API. `EXTENSION_ORIGINS` (comma list of
 * `chrome-extension://<id>`) is read at call time. A request whose `Origin` matches an entry
 * exactly (a) may skip the ALTCHA check and (b) gets that one origin back in
 * `Access-Control-Allow-Origin`. An `Origin` header can be forged by a non-browser client, so
 * the match is never an authentication: every other guard (rate limit, validation, caps) still
 * applies. There is no wildcard: `*`, `null` and empty entries never match.
 */
export function extensionOrigins(): string[] {
  return (process.env.EXTENSION_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "*" && s.toLowerCase() !== "null");
}

/** The request's Origin when it is an allowed extension origin, else null. */
export function extensionOrigin(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  return extensionOrigins().includes(origin) ? origin : null;
}

/** `Vary: Origin` always (the answer depends on it); the grant only for an extension origin. */
export function corsHeaders(origin: string | null): Record<string, string> {
  return origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : { Vary: "Origin" };
}
