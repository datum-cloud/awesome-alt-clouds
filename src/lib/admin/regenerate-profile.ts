/**
 * Recreate a cloud's profile from its website (admin "Recreate profile"). The same generator
 * as approve (`buildProfile`: fetch the site, ask Claude, clean the text) replaces every field,
 * the body and the provider updates, and the profile goes back to `draft` for review.
 *
 * One batch, compare-and-set first: the audit row is only written while the profile still has
 * the `updated_at` read before generating (a concurrent status flip or recreate wins), and every
 * other statement is guarded by that audit row, so a lost race writes nothing. The audit payload
 * keeps the previous profile, so a regretted recreate can be put back by hand.
 */
import { randomUUID } from "node:crypto";
import { invalidate } from "../data/cache";
import { getDb } from "../db";
import {
  PRICING_MODELS,
  buildProfile as defaultBuildProfile,
  upsertDraftProfileStmts,
  type ProfileRow,
  type ServiceInput,
} from "../intake/approve/profile";

export type RegenerateResult =
  { ok: true; slug: string } | { ok: false; status: 404 | 409 | 502 | 503; error: string };

export interface RegenerateDeps {
  buildProfile?: (service: ServiceInput) => Promise<ProfileRow | null>;
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

export async function regenerateProfile(
  slug: string,
  actor: string,
  deps: RegenerateDeps = {}
): Promise<RegenerateResult> {
  if (!deps.buildProfile && !process.env.ANTHROPIC_API_KEY) {
    return { ok: false, status: 503, error: "Profile generation is not configured on this server" };
  }
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT c.id, c.name, c.url, c.score, c.category, c.description, p.status, p.tagline," +
      " p.headquarters, p.founded_year, p.pricing_model, p.open_source, p.logo, p.regions," +
      " p.services, p.socials, p.body_md, p.updated_at, p.cloud_id AS p_id" +
      " FROM clouds c LEFT JOIN profiles p ON p.cloud_id = c.id WHERE c.slug = ?",
    args: [slug],
  });
  if (!rows.length) return { ok: false, status: 404, error: "Not found" };
  const cur = rows[0];
  const profileFor = () =>
    (deps.buildProfile ?? ((s: ServiceInput) => defaultBuildProfile(s)))({
      name: String(cur.name),
      url: String(cur.url),
      score: Number(cur.score),
      category: String(cur.category ?? ""),
      description: String(cur.description ?? ""),
    });
  const cloudId = Number(cur.id);
  // A cloud without a profile (any score) gets its first draft the same way.
  if (cur.p_id == null) return createProfile(db, slug, cloudId, String(cur.url), actor, profileFor);
  const updates = await db.execute({
    sql: "SELECT date, kind, title, body, url FROM profile_updates WHERE cloud_id = ? ORDER BY id",
    args: [cloudId],
  });

  const profile = await profileFor();
  if (!profile) {
    return { ok: false, status: 502, error: "Could not generate a profile, try again" };
  }
  const pricing =
    profile.pricingModel && (PRICING_MODELS as readonly string[]).includes(profile.pricingModel)
      ? profile.pricingModel
      : null;

  const ts = now();
  const payload = JSON.stringify({
    slug,
    nonce: randomUUID().replaceAll("-", ""),
    previous: {
      status: cur.status,
      tagline: cur.tagline,
      headquarters: cur.headquarters,
      founded_year: cur.founded_year,
      pricing_model: cur.pricing_model,
      open_source: cur.open_source,
      logo: cur.logo,
      regions: cur.regions,
      services: cur.services,
      socials: cur.socials,
      body_md: cur.body_md,
      updates: updates.rows.map((u) => ({ ...u })),
    },
  });
  const guard = "EXISTS (SELECT 1 FROM audit_log WHERE payload = ?)";
  await db.batch(
    [
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, 'profile.regenerate', 'profile', ?, ?, ?" +
          " WHERE EXISTS (SELECT 1 FROM profiles WHERE cloud_id = ? AND updated_at = ?)",
        args: [actor, cloudId, payload, ts, cloudId, String(cur.updated_at)],
      },
      {
        sql:
          "UPDATE profiles SET status = 'draft', tagline = ?, headquarters = ?, founded_year = ?," +
          " pricing_model = ?, open_source = ?, logo = ?, regions = ?, services = ?, socials = ?," +
          ` body_md = ?, updated_at = ? WHERE cloud_id = ? AND ${guard}`,
        args: [
          profile.tagline,
          profile.headquarters,
          profile.foundedYear,
          pricing,
          profile.openSource === null ? null : profile.openSource ? 1 : 0,
          profile.logo,
          JSON.stringify(profile.regions),
          JSON.stringify(profile.services),
          JSON.stringify(profile.socials),
          profile.bodyMd,
          ts,
          cloudId,
          payload,
        ],
      },
      {
        sql: `DELETE FROM profile_updates WHERE cloud_id = ? AND ${guard}`,
        args: [cloudId, payload],
      },
      ...profile.updates.map((u) => ({
        sql:
          "INSERT INTO profile_updates (cloud_id, date, kind, title, body, url)" +
          ` SELECT ?, ?, ?, ?, ?, ? WHERE ${guard}`,
        args: [cloudId, u.date, u.kind, u.title, u.body, u.url ?? null, payload],
      })),
    ],
    "write"
  );
  const won = await db.execute({
    sql: "SELECT 1 FROM audit_log WHERE target_type = 'profile' AND target_id = ? AND payload = ?",
    args: [cloudId, payload],
  });
  if (!won.rows.length) {
    return { ok: false, status: 409, error: "The profile changed meanwhile, reload and try again" };
  }
  invalidate("profiles");
  return { ok: true, slug };
}

/**
 * First profile of a cloud that has none: the approve job's insert (`upsertDraftProfileStmts`,
 * which never overwrites), guarded by the audit row, which is only written while the cloud still
 * has no profile. A profile created meanwhile (another Generate, a manual edit) wins: 409.
 */
async function createProfile(
  db: Awaited<ReturnType<typeof getDb>>,
  slug: string,
  cloudId: number,
  url: string,
  actor: string,
  profileFor: () => Promise<ProfileRow | null>
): Promise<RegenerateResult> {
  const profile = await profileFor();
  if (!profile) return { ok: false, status: 502, error: "Could not generate a profile, try again" };
  const ts = now();
  const payload = JSON.stringify({
    slug,
    nonce: randomUUID().replaceAll("-", ""),
    previous: null,
  });
  await db.batch(
    [
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, 'profile.regenerate', 'profile', ?, ?, ?" +
          " WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE cloud_id = ?)",
        args: [actor, cloudId, payload, ts, cloudId],
      },
      ...upsertDraftProfileStmts(profile, url, {
        sql: "EXISTS (SELECT 1 FROM audit_log WHERE payload = ?)",
        args: [payload],
      }),
    ],
    "write"
  );
  const won = await db.execute({
    sql: "SELECT 1 FROM audit_log WHERE target_type = 'profile' AND target_id = ? AND payload = ?",
    args: [cloudId, payload],
  });
  if (!won.rows.length) {
    return { ok: false, status: 409, error: "The profile changed meanwhile, reload and try again" };
  }
  invalidate("profiles");
  return { ok: true, slug };
}
