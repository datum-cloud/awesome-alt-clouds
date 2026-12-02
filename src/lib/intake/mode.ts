/**
 * Which path runs intake: `server` (the admin's Evaluate/Approve buttons do the work inside
 * the server) or `actions` (GitHub Actions jobs started by `repository_dispatch`). Exactly
 * one is live: the server publishes its mode in `settings` and the Python jobs exit without
 * work while it says `server` (`scripts/lib/intake_mode.py`).
 */
import { getDb } from "../db";

export type RunnerMode = "server" | "actions";

/** `INTAKE_RUNNER`, default `actions`; any other value throws (fail closed). */
export function intakeRunnerMode(env: NodeJS.ProcessEnv = process.env): RunnerMode {
  const v = (env.INTAKE_RUNNER ?? "").trim().toLowerCase();
  if (v === "" || v === "actions") return "actions";
  if (v === "server") return "server";
  throw new Error(`INTAKE_RUNNER must be 'server' or 'actions', got '${v}'`);
}

export async function publishRunnerMode(mode: RunnerMode): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql:
      "INSERT INTO settings (key, value, updated_at) VALUES ('intake_runner', ?, ?)" +
      " ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    args: [mode, new Date().toISOString()],
  });
}

let published: Promise<void> | undefined;

export function resetModePublished(): void {
  published = undefined;
}

/**
 * Publish this process's mode once (called from the middleware on the first request). Never
 * throws and never delays a request: a failure is logged and retried by the next request.
 * Skipped quietly while there is no database (the build prerenders without one).
 */
export function ensureModePublished(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!env.TURSO_DATABASE_URL) return Promise.resolve();
  if (!published) {
    let mode: RunnerMode;
    try {
      mode = intakeRunnerMode(env);
    } catch (e) {
      console.error(e instanceof Error ? e.message : "invalid INTAKE_RUNNER");
      return Promise.resolve();
    }
    published = publishRunnerMode(mode).catch((e) => {
      published = undefined;
      console.error("intake mode: could not publish", e instanceof Error ? e.message : "unknown");
    });
  }
  return published;
}
