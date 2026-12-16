/** Read queries for the admin profiles page. */
import { getDb } from "../db";
import { PAGE_SIZE } from "./queries";

export interface ProfileListItem {
  slug: string;
  name: string;
  status: "draft" | "reviewed";
  updatedAt: string;
}

export async function listProfiles(
  status: "draft" | "reviewed",
  page: number
): Promise<{ items: ProfileListItem[]; hasMore: boolean }> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT c.slug AS slug, c.name AS name, p.status AS status, p.updated_at AS updated_at" +
      " FROM profiles p JOIN clouds c ON c.id = p.cloud_id WHERE p.status = ?" +
      " ORDER BY c.slug LIMIT ? OFFSET ?",
    args: [status, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE],
  });
  return {
    items: rows.slice(0, PAGE_SIZE).map((r) => ({
      slug: String(r.slug),
      name: String(r.name),
      status: String(r.status) === "reviewed" ? "reviewed" : "draft",
      updatedAt: String(r.updated_at),
    })),
    hasMore: rows.length > PAGE_SIZE,
  };
}
