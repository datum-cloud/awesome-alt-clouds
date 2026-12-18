/** Read queries for the admin profiles page. */
import { getDb } from "../db";
import { PAGE_SIZE } from "./queries";
import { likePattern } from "./search";

/** The tabs of /admin/profiles: profiles by status, or clouds that have no profile yet. */
export const PROFILE_TABS = ["draft", "reviewed", "missing"] as const;
export type ProfileTab = (typeof PROFILE_TABS)[number];

export function isProfileTab(v: unknown): v is ProfileTab {
  return typeof v === "string" && (PROFILE_TABS as readonly string[]).includes(v);
}

export interface ProfileListItem {
  slug: string;
  name: string;
  /** null on the `missing` tab (no profile). */
  status: "draft" | "reviewed" | null;
  /** Profile `updated_at`; null when there is no profile. */
  updatedAt: string | null;
  score: number;
  hidden: boolean;
}

export async function listProfiles(
  tab: ProfileTab,
  page: number,
  q: string | null = null
): Promise<{ items: ProfileListItem[]; hasMore: boolean; total: number }> {
  const db = await getDb();
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (tab === "missing") {
    where.push("p.cloud_id IS NULL");
  } else {
    where.push("p.status = ?");
    args.push(tab);
  }
  if (q) {
    const like = likePattern(q);
    where.push("(c.name LIKE ? ESCAPE '\\' OR c.slug LIKE ? ESCAPE '\\')");
    args.push(like, like);
  }
  const from = ` FROM clouds c LEFT JOIN profiles p ON p.cloud_id = c.id WHERE ${where.join(" AND ")}`;
  const count = await db.execute({ sql: `SELECT count(*) AS n${from}`, args });
  const { rows } = await db.execute({
    sql:
      "SELECT c.slug AS slug, c.name AS name, c.score AS score, c.hidden AS hidden," +
      " p.status AS status, p.updated_at AS updated_at" +
      from +
      " ORDER BY c.slug LIMIT ? OFFSET ?",
    args: [...args, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE],
  });
  return {
    items: rows.slice(0, PAGE_SIZE).map((r) => ({
      slug: String(r.slug),
      name: String(r.name),
      status: r.status == null ? null : String(r.status) === "reviewed" ? "reviewed" : "draft",
      updatedAt: r.updated_at == null ? null : String(r.updated_at),
      score: Number(r.score),
      hidden: Number(r.hidden) === 1,
    })),
    hasMore: rows.length > PAGE_SIZE,
    total: Number(count.rows[0].n),
  };
}
