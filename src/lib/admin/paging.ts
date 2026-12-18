/** Numbered paging for the admin lists. */

/** Number of pages for `total` rows (at least 1, so an empty list still has page 1). */
export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}

/**
 * Page numbers to show: always the first and last, the current page and `around` pages on
 * each side; gaps become `"…"`. E.g. page 6 of 20 → 1 … 4 5 6 7 8 … 20.
 */
export function pageList(current: number, pages: number, around = 2): (number | "…")[] {
  const keep = new Set<number>([1, pages]);
  for (let p = current - around; p <= current + around; p++) if (p >= 1 && p <= pages) keep.add(p);
  const sorted = [...keep].sort((a, b) => a - b);
  const out: (number | "…")[] = [];
  sorted.forEach((p, i) => {
    const prev = sorted[i - 1];
    if (prev !== undefined && p - prev === 2) out.push(prev + 1);
    else if (prev !== undefined && p - prev > 2) out.push("…");
    out.push(p);
  });
  return out;
}
