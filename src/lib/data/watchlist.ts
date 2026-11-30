import type { WatchlistEntry } from "../watchlist";
import { getDb } from "../db";
import { CACHE_TTL_MS, cached } from "./cache";

export type { WatchlistEntry };

export function getWatchlist(): Promise<WatchlistEntry[]> {
  return cached("watchlist", CACHE_TTL_MS, async () => {
    const db = await getDb();
    const { rows } = await db.execute(
      "SELECT id, name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed FROM watchlist ORDER BY id"
    );
    return rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      url: String(r.url),
      category: String(r.category),
      dateAdded: String(r.date_added),
      reasonNotQualifying: String(r.reason_not_qualifying),
      criteriaNeed: String(r.criteria_need),
      lastReviewed: String(r.last_reviewed),
    }));
  });
}
