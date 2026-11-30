/** Intake status machine. Mirrors scripts/lib/intake_status.py (tests/test_intake_status_sync.py fails on drift). */
export type Status =
  | "queued"
  | "evaluating"
  | "evaluated"
  | "approving"
  | "failed"
  | "approved"
  | "rejected"
  | "duplicate"
  | "watchlisted";

export const TRANSITIONS: Record<Status, readonly Status[]> = {
  queued: ["evaluating", "failed"],
  evaluating: ["evaluated", "duplicate", "failed", "queued"],
  evaluated: ["approving", "rejected", "watchlisted", "queued"],
  approving: ["approved", "evaluated"],
  failed: ["queued"],
  approved: [],
  rejected: [],
  duplicate: [],
  watchlisted: [],
} as const;

export function canTransition(src: string, dst: string): boolean {
  const next = (TRANSITIONS as Record<string, readonly string[]>)[src];
  return !!next && next.includes(dst);
}
