/** Tiny in-process TTL cache with stale-on-error semantics. */

export const CACHE_TTL_MS = 60_000;

interface Entry {
  value: unknown;
  loadedAt: number;
}

const entries = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

/**
 * Fresh value within `ttlMs`; otherwise reload. If the reload throws and a stale
 * value exists, log and return the stale one; with nothing cached, rethrow.
 * Concurrent callers share one in-flight load.
 */
export async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit && Date.now() - hit.loadedAt < ttlMs) return hit.value as T;

  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;

  const run = (async () => {
    try {
      const value = await load();
      entries.set(key, { value, loadedAt: Date.now() });
      return value;
    } catch (err) {
      if (hit) {
        console.error(`[cache] reload of "${key}" failed, serving stale value:`, err);
        return hit.value as T;
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, run);
  return run;
}

/** Forget everything (tests). */
export function clearCache(): void {
  entries.clear();
  inflight.clear();
}
