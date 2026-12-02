/** Best-effort repository_dispatch to GitHub Actions. Never throws. */
/**
 * Events the workflows listen for: `evaluate-submission` {batch_id | submission_id},
 * `approve-submission` {id}, `evaluate-graduation` {id}, `approve-graduation` {id} and
 * `data-changed` {} (production only; triggers sync-readme.yml). `target`/`db` are added here.
 */
import { intakeRunnerMode } from "./mode";

export type EventType =
  | "evaluate-submission"
  | "approve-submission"
  | "evaluate-graduation"
  | "approve-graduation"
  | "data-changed";

const ENDPOINT = "https://api.github.com/repos/datum-cloud/awesome-alt-clouds/dispatches";

export type DispatchTarget = { target: "production" } | { target: "preview"; db: string };

/**
 * Derive production vs preview from DATA_ENV AND the DB host (`alt-clouds-pv-<slug>-<org>.turso.io`).
 * Fails closed: throws unless DATA_ENV and the host agree.
 */
export function dispatchTarget(): DispatchTarget {
  const env = (process.env.DATA_ENV ?? "").trim().toLowerCase();
  let host = "";
  try {
    host = new URL(process.env.TURSO_DATABASE_URL ?? "").hostname.toLowerCase();
  } catch {
    /* fall through */
  }
  const isPvHost = host.startsWith("alt-clouds-pv-");
  if (env === "production") {
    if (isPvHost || !host.endsWith(".turso.io")) {
      throw new Error("DATA_ENV=production does not match the database host");
    }
    return { target: "production" };
  }
  if (env !== "preview") {
    throw new Error("DATA_ENV must be production or preview to dispatch");
  }
  let name = host.endsWith(".turso.io") ? host.slice(0, -".turso.io".length) : "";
  const org = (process.env.TURSO_ORG ?? "").trim().toLowerCase();
  if (org && name.endsWith(`-${org}`)) name = name.slice(0, -(org.length + 1));
  else if (name.includes("-")) name = name.slice(0, name.lastIndexOf("-"));
  if (!/^alt-clouds-pv-[a-z0-9-]{1,40}$/.test(name)) {
    throw new Error(`cannot derive preview database from host '${host}'`);
  }
  return { target: "preview", db: name };
}

export async function dispatch(
  eventType: EventType,
  payload: Record<string, unknown>
): Promise<boolean> {
  try {
    // Server mode: the admin buttons do the work inside the server, so no Actions job is
    // started (and exactly one runner stays live). README sync is unaffected.
    if (eventType !== "data-changed" && intakeRunnerMode() === "server") return false;
    const target = dispatchTarget();
    // Callers never choose the target or db.
    const rest = { ...payload };
    delete rest.target;
    delete rest.db;
    if (target.target === "preview" && eventType === "data-changed") return true;
    const token = process.env.GITHUB_DISPATCH_TOKEN;
    if (!token) {
      console.error("dispatch: GITHUB_DISPATCH_TOKEN is not set");
      return false;
    }
    const res = await fetch(ENDPOINT, {
      method: "POST",
      signal: AbortSignal.timeout(5000), // best-effort: never hold the caller on a slow GitHub
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        event_type: eventType,
        client_payload: { ...rest, ...target },
      }),
    });
    if (res.status !== 204) {
      console.error(`dispatch ${eventType}: GitHub returned ${res.status}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`dispatch ${eventType} failed`, e);
    return false;
  }
}
