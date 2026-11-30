/**
 * libSQL / Turso client for the site (build time and SSR).
 *
 * Env is read from `process.env` at call time, never `import.meta.env`, so Vite
 * cannot inline a value at build time. `assertDbMatchesEnv` mirrors
 * `assert_db_matches_env` in `scripts/lib/db.py`; keep them in sync.
 */
import type { Client } from "@libsql/client";

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Refuse to connect to a database that does not belong to `dataEnv`.
 *
 * Turso hosts look like `<db>-<org>.turso.io`. Production must hit
 * `alt-clouds-<org>.`, a preview must hit `alt-clouds-pv-`, and `file:` or bare
 * paths are only allowed when `dataEnv` is unset, empty or `local`.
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
  const host = hostnameOf(url);
  let expected: string;
  if (env === "production") {
    if (!org) throw new Error("DATA_ENV=production requires TURSO_ORG");
    expected = `alt-clouds-${org}.`;
  } else {
    expected = "alt-clouds-pv-";
  }
  if (!host.startsWith(expected)) {
    throw new Error(
      `DATA_ENV=${env} requires a database host starting with '${expected}', got '${host}'`
    );
  }
}

let clientPromise: Promise<Client> | undefined;

async function connect(): Promise<Client> {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) throw new Error("TURSO_DATABASE_URL is not set");
  assertDbMatchesEnv(url, process.env.DATA_ENV, process.env.TURSO_ORG);
  const authToken = process.env.TURSO_AUTH_TOKEN || undefined;
  if (url.startsWith("file:")) {
    // Native module: kept out of the SSR bundle (also `vite.ssr.external`).
    const { createClient } = await import(/* @vite-ignore */ "@libsql/client");
    return createClient({ url });
  }
  const { createClient } = await import("@libsql/client/web");
  return createClient({ url, authToken });
}

/** Singleton client. A failed connect is not cached, so the next call retries. */
export function getDb(): Promise<Client> {
  if (!clientPromise) {
    const pending = connect();
    clientPromise = pending;
    pending.catch(() => {
      if (clientPromise === pending) clientPromise = undefined;
    });
  }
  return clientPromise;
}

/** Drop the cached client (tests). */
export function resetDb(): void {
  clientPromise = undefined;
}
