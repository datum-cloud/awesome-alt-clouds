/**
 * The in-server intake scheduler (INTAKE_RUNNER=server): every INTAKE_SCHEDULER_SECONDS
 * (default 120) it evaluates the due rows of both queues, so a submission is evaluated without
 * a maintainer clicking Evaluate. Approve stays a maintainer action.
 *
 * compute/server.js starts it after the server listens, from its own bundle
 * (dist/server/intake-scheduler.mjs, compute/bundle.js); `npm run dev` never starts it.
 *
 * - Each evaluation keeps its own deadline and the daily cap (src/lib/admin/evaluate.ts), and
 *   rows are claimed by compare-and-set, so a tick racing a maintainer click or another
 *   instance evaluates each row once.
 * - If Datum freezes the instance between requests, the timer simply resumes when it wakes;
 *   an evaluation cut off by a freeze leaves an `evaluating` row that a later tick picks up
 *   once it is older than EVALUATING_STALE_MINUTES.
 * - Every tick logs one line: it doubles as a heartbeat showing whether the instance idles.
 */
import { evaluateDue } from "../admin/evaluate";
import type { Table } from "./repo";
import { ensureModePublished, intakeRunnerMode } from "./mode";

export const DEFAULT_SCHEDULER_SECONDS = 120;
/** First tick shortly after start, so a fresh deploy picks up a waiting queue. */
export const START_DELAY_MS = 15_000;

const TABLES: Table[] = ["submissions", "graduation_requests"];

/** The tick period in ms, or null when this process must not run the scheduler. */
export function schedulerIntervalMs(env: NodeJS.ProcessEnv = process.env): number | null {
  let mode;
  try {
    mode = intakeRunnerMode(env);
  } catch {
    return null;
  }
  if (mode !== "server") return null;
  const raw = (env.INTAKE_SCHEDULER_SECONDS ?? "").trim();
  if (raw === "0") return null;
  const n = Number(raw);
  const seconds = raw !== "" && Number.isInteger(n) && n > 0 ? n : DEFAULT_SCHEDULER_SECONDS;
  return seconds * 1000;
}

export type TickSummary = Record<Table, number | "error">;

/** One pass over both queues. Never throws for a single table's failure. */
export async function runIntakeTick(): Promise<TickSummary> {
  await ensureModePublished();
  const entries = await Promise.all(
    TABLES.map(async (table): Promise<[Table, number | "error"]> => {
      try {
        const r = await evaluateDue(table, "scheduler");
        const results = (r.body as { results?: unknown[] }).results;
        return [table, Array.isArray(results) ? results.length : 0];
      } catch (e) {
        console.error(`[scheduler] ${table}:`, e instanceof Error ? e.message : "unknown");
        return [table, "error"];
      }
    })
  );
  return Object.fromEntries(entries) as TickSummary;
}

export interface SchedulerOptions {
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
  /** Wall clock (tests). */
  now?: () => number;
}

export interface SchedulerHandle {
  /**
   * Called by compute/server.js on every request: ticks now when the last tick started more than
   * one period ago by the wall clock. Needed because Datum parks an idle unikernel in a snapshot
   * and the timers' monotonic clock does not advance while it is parked, so the interval alone
   * can stall for hours; the wall clock is right again as soon as the instance is restored.
   */
  onRequest(): void;
  stop(): void;
}

/** Start the scheduler; returns its handle, or null when the scheduler is off. */
export function startIntakeScheduler(opts: SchedulerOptions = {}): SchedulerHandle | null {
  const intervalMs = schedulerIntervalMs(opts.env ?? process.env);
  if (intervalMs === null) return null;
  const log = opts.log ?? ((m: string) => console.log(m));
  const error = opts.error ?? ((m: string) => console.error(m));
  const now = opts.now ?? Date.now;

  let running = false;
  let lastStarted: number | null = null;
  const tick = async () => {
    if (running) {
      log(
        `[scheduler] tick ${new Date(now()).toISOString()} skipped (previous tick still running)`
      );
      return;
    }
    running = true;
    const started = now();
    lastStarted = started;
    try {
      const s = await runIntakeTick();
      log(
        `[scheduler] tick ${new Date(started).toISOString()} submissions=${s.submissions}` +
          ` graduations=${s.graduation_requests} ${now() - started}ms`
      );
    } catch (e) {
      error(`[scheduler] tick failed: ${e instanceof Error ? e.message : "unknown"}`);
    } finally {
      running = false;
    }
  };

  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    void tick();
    interval = setInterval(() => void tick(), intervalMs);
  }, START_DELAY_MS);
  log(`[scheduler] started: every ${intervalMs / 1000} s`);
  return {
    onRequest() {
      if (running) return;
      if (lastStarted !== null && now() - lastStarted < intervalMs) return;
      void tick();
    },
    stop() {
      clearTimeout(first);
      if (interval) clearInterval(interval);
    },
  };
}
