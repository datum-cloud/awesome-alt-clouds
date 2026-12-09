/**
 * The env/database guard, kept free of imports so compute/server.js can load it
 * on its own (bundled to dist/server/db-guard.mjs by compute/bundle.js) and
 * refuse to start before the first request. Mirrors `assert_db_matches_env` in
 * `scripts/lib/db.py`; keep them in sync.
 */
function parseUrl(url: string): { scheme: string; host: string } {
  try {
    const u = new URL(url);
    return { scheme: u.protocol.replace(/:$/, "").toLowerCase(), host: u.hostname.toLowerCase() };
  } catch {
    return { scheme: "", host: "" };
  }
}

/**
 * Refuse to connect to a database that does not belong to `dataEnv`.
 *
 * Turso hosts look like `<db>-<org>.turso.io`. Production must hit
 * `alt-cloud-<org>.` (the production database is `alt-cloud`), a preview must hit `alt-clouds-pv-`, and `file:` or bare
 * paths are only allowed when `dataEnv` is unset, empty or `local`.
 * For production and preview the scheme must be `libsql://` or `https://`
 * (never plain `http://`) and the host must end with `.turso.io`.
 */
export function assertDbMatchesEnv(
  url: string,
  dataEnv: string | undefined | null,
  org: string | undefined | null
): void {
  const env = (dataEnv ?? "").trim();
  if (env === "" || env === "local") return;
  if (env !== "production" && env !== "preview") {
    throw new Error(`Unknown DATA_ENV '${env}' (expected production, preview or local)`);
  }
  if (url.startsWith("file:") || !url.includes("://")) {
    throw new Error(`DATA_ENV=${env} refuses a local database URL ('${url}')`);
  }
  const { scheme, host } = parseUrl(url);
  if (scheme !== "libsql" && scheme !== "https") {
    throw new Error(`DATA_ENV=${env} requires a libsql:// or https:// URL, got ${scheme}://`);
  }
  if (!host.endsWith(".turso.io")) {
    throw new Error(`DATA_ENV=${env} requires a *.turso.io database host, got '${host}'`);
  }
  let expected: string;
  if (env === "production") {
    if (!org) throw new Error("DATA_ENV=production requires TURSO_ORG");
    expected = `alt-cloud-${org.trim().toLowerCase()}.`;
  } else {
    expected = "alt-clouds-pv-";
  }
  if (!host.startsWith(expected)) {
    throw new Error(
      `DATA_ENV=${env} requires a database host starting with '${expected}', got '${host}'`
    );
  }
}

/**
 * ADMIN_AUTH_MODE=preview skips the JumpCloud login, so it is only allowed on a preview
 * (DATA_ENV=preview, case-insensitive). Anything else refuses to start.
 */
export function assertAdminAuthMode(
  mode: string | undefined | null,
  dataEnv: string | undefined | null,
  siteOriginOverride?: string | undefined | null
): void {
  assertAdminSiteOrigin(siteOriginOverride, dataEnv);
  const m = (mode ?? "").trim().toLowerCase();
  if (m === "" || m === "oidc") return;
  if (m !== "preview") {
    throw new Error(`ADMIN_AUTH_MODE must be unset, oidc or preview (got ${JSON.stringify(m)})`);
  }
  if ((dataEnv ?? "").trim().toLowerCase() !== "preview") {
    throw new Error("ADMIN_AUTH_MODE=preview requires DATA_ENV=preview");
  }
}

/**
 * Validate an ADMIN_SITE_ORIGIN override. Returns the canonical origin, null when
 * unset/empty, and throws on anything that is not an http(s) origin (https only
 * unless DATA_ENV is local/unset). The literal origin "null" is never valid.
 */
export function assertAdminSiteOrigin(
  raw: string | undefined | null,
  dataEnv: string | undefined | null
): string | null {
  const value = (raw ?? "").trim();
  if (value === "") return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error("ADMIN_SITE_ORIGIN is not a valid URL");
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin === "null") {
    throw new Error("ADMIN_SITE_ORIGIN must be an http(s) origin");
  }
  const env = (dataEnv ?? "").trim().toLowerCase();
  if (u.protocol === "http:" && env !== "" && env !== "local") {
    throw new Error("ADMIN_SITE_ORIGIN must be https unless DATA_ENV is local");
  }
  return u.origin;
}
