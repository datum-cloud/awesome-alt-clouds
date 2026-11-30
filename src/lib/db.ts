/**
 * libSQL / Turso client for the site (build time and SSR).
 *
 * Env is read from `process.env` at call time, never `import.meta.env`, so Vite
 * cannot inline a value at build time. `assertDbMatchesEnv` mirrors
 * `assert_db_matches_env` in `scripts/lib/db.py`; keep them in sync.
 */
import type { Client } from "@libsql/client";

import { assertDbMatchesEnv } from "./db-guard";

export { assertDbMatchesEnv };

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
