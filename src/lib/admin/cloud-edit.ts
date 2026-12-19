/**
 * Manual edit of a cloud (name, description, category, tags) and its profile, from
 * /admin/profiles/<slug>/edit. Works for any cloud, hidden ones included; a cloud without a
 * profile gets a new draft profile when the edit fills in any profile field.
 *
 * One batch, compare-and-set first: the `cloud.edit` audit row is only written while the cloud
 * and the profile still have the `updated_at` the form was rendered with (or the profile is
 * still absent), and every other statement is guarded by that audit row, so a lost race writes
 * nothing (409). The payload keeps the previous values of every changed field, so an edit can
 * be put back by hand. The profile status is never changed here. README-facing fields (name,
 * description, category, tags) dispatch `data-changed` (the watchlist mirror re-renders).
 */
import { randomUUID } from "node:crypto";
import { invalidate } from "../data/cache";
import { getDb } from "../db";
import { dispatch } from "../intake/dispatch";
import { MAX_TAGS, MAX_WORKLOAD_TAGS } from "../intake/evaluate/classify";
import { PRICING_MODELS } from "../intake/approve/profile";
import { cleanProfileText } from "../intake/approve/profile-text";
import { cleanReadmeText } from "../readme-text";
import { CATEGORIES, STATUS_TAGS, isValidTag, tagFamily } from "../taxonomy";

const WORKLOAD = "Workload Clouds";
const SOCIAL_KEYS = ["x", "linkedin", "github", "website"] as const;
type SocialKey = (typeof SOCIAL_KEYS)[number];

export const EDIT_LIMITS = {
  tagline: 200,
  headquarters: 120,
  url: 500,
  listItems: 40,
  listItem: 100,
  bodyMd: 20_000,
} as const;

export interface CloudFields {
  name: string;
  description: string;
  category: string;
  tags: string[];
}

export interface ProfileFields {
  tagline: string | null;
  headquarters: string | null;
  foundedYear: number | null;
  pricingModel: string | null;
  openSource: boolean | null;
  logo: string | null;
  regions: string[];
  services: string[];
  socials: Partial<Record<SocialKey, string>>;
  bodyMd: string;
}

export interface CloudForEdit {
  id: number;
  slug: string;
  url: string;
  score: number;
  unverified: boolean;
  hidden: boolean;
  updatedAt: string;
  cloud: CloudFields;
  /** null when the cloud has no profile yet. */
  profile: (ProfileFields & { status: "draft" | "reviewed"; updatedAt: string }) | null;
}

function jsonList(v: unknown): string[] {
  try {
    const parsed = JSON.parse(String(v ?? "[]"));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function jsonSocials(v: unknown): Partial<Record<SocialKey, string>> {
  try {
    const parsed = JSON.parse(String(v ?? "{}"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Partial<Record<SocialKey, string>> = {};
    for (const k of SOCIAL_KEYS) if (typeof parsed[k] === "string" && parsed[k]) out[k] = parsed[k];
    return out;
  } catch {
    return {};
  }
}

const strOrNull = (v: unknown) => (v == null || v === "" ? null : String(v));

export async function loadCloudForEdit(slug: string): Promise<CloudForEdit | null> {
  const db = await getDb();
  const { rows } = await db.execute({
    sql:
      "SELECT c.id, c.slug, c.name, c.url, c.description, c.score, c.unverified, c.hidden," +
      " c.category, c.updated_at AS c_updated_at, p.cloud_id AS p_id, p.status, p.tagline," +
      " p.headquarters, p.founded_year, p.pricing_model, p.open_source, p.logo, p.regions," +
      " p.services, p.socials, p.body_md, p.updated_at AS p_updated_at" +
      " FROM clouds c LEFT JOIN profiles p ON p.cloud_id = c.id WHERE c.slug = ?",
    args: [slug],
  });
  if (!rows.length) return null;
  const r = rows[0];
  const id = Number(r.id);
  const tags = await db.execute({
    sql: "SELECT tag FROM cloud_tags WHERE cloud_id = ? ORDER BY position",
    args: [id],
  });
  return {
    id,
    slug: String(r.slug),
    url: String(r.url),
    score: Number(r.score),
    unverified: Number(r.unverified) === 1,
    hidden: Number(r.hidden) === 1,
    updatedAt: String(r.c_updated_at),
    cloud: {
      name: String(r.name),
      description: String(r.description),
      category: String(r.category),
      tags: tags.rows.map((t) => String(t.tag)),
    },
    profile:
      r.p_id == null
        ? null
        : {
            status: String(r.status) === "reviewed" ? "reviewed" : "draft",
            updatedAt: String(r.p_updated_at),
            tagline: strOrNull(r.tagline),
            headquarters: strOrNull(r.headquarters),
            foundedYear: r.founded_year == null ? null : Number(r.founded_year),
            pricingModel: strOrNull(r.pricing_model),
            openSource: r.open_source == null ? null : Number(r.open_source) === 1,
            logo: strOrNull(r.logo),
            regions: jsonList(r.regions),
            services: jsonList(r.services),
            socials: jsonSocials(r.socials),
            bodyMd: String(r.body_md ?? ""),
          },
  };
}

export type FieldError = { field: string; error: string };
type Valid<T> = { ok: true; value: T } | ({ ok: false } & FieldError);

const fail = (field: string, error: string): { ok: false } & FieldError => ({
  ok: false,
  field,
  error,
});

/** Optional single-line profile text: null when empty, error when too long. */
function optText(field: string, v: unknown, max: number): Valid<string | null> {
  if (v != null && typeof v !== "string") return fail(field, `${field} must be text`);
  const s = cleanProfileText(v);
  if (s && s.length > max) return fail(field, `${field} must be at most ${max} characters`);
  return { ok: true, value: s };
}

function optHttpUrl(field: string, v: unknown): Valid<string | null> {
  if (v == null || v === "") return { ok: true, value: null };
  if (typeof v !== "string") return fail(field, `${field} must be text`);
  const s = v.trim();
  if (!s) return { ok: true, value: null };
  if (s.length > EDIT_LIMITS.url) return fail(field, `${field} is too long`);
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
  } catch {
    return fail(field, `${field} must be an http:// or https:// URL`);
  }
  if (/[\s<>"]/.test(s)) return fail(field, `${field} contains characters that are not allowed`);
  return { ok: true, value: s };
}

function textList(field: string, v: unknown): Valid<string[]> {
  if (v == null) return { ok: true, value: [] };
  if (!Array.isArray(v)) return fail(field, `${field} must be a list`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") return fail(field, `${field} must be a list of text`);
    const s = cleanProfileText(item);
    if (!s) continue;
    if (s.length > EDIT_LIMITS.listItem)
      return fail(field, `each ${field} entry must be at most ${EDIT_LIMITS.listItem} characters`);
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > EDIT_LIMITS.listItems)
    return fail(field, `at most ${EDIT_LIMITS.listItems} ${field} entries`);
  return { ok: true, value: out };
}

/** Tags as a maintainer typed them: strict (an invalid tag is an error, never dropped). */
export function validateTags(category: string, v: unknown): Valid<string[]> {
  if (!Array.isArray(v)) return fail("tags", "tags must be a list");
  const out: string[] = [];
  let workload = 0;
  for (const raw of v) {
    if (typeof raw !== "string") return fail("tags", "tags must be a list of text");
    const tag = raw.trim().toLowerCase();
    if (!tag || out.includes(tag)) continue;
    if ((STATUS_TAGS as readonly string[]).includes(tag))
      return fail("tags", `'${tag}' is set by graduation, not as a tag`);
    if (!isValidTag(tag)) return fail("tags", `unknown tag '${tag}'`);
    if (tagFamily(tag)) {
      if (category !== WORKLOAD)
        return fail("tags", `'${tag}' is a workload tag, only allowed on ${WORKLOAD}`);
      workload += 1;
    }
    out.push(tag);
  }
  if (workload > MAX_WORKLOAD_TAGS)
    return fail("tags", `at most ${MAX_WORKLOAD_TAGS} workload tags`);
  if (out.length > MAX_TAGS) return fail("tags", `at most ${MAX_TAGS} tags`);
  return { ok: true, value: out };
}

export interface EditInput {
  cloud: CloudFields;
  profile: ProfileFields;
}

export function validateEdit(body: Record<string, unknown>): Valid<EditInput> {
  const name = cleanReadmeText("name", body.name);
  if (!name.ok) return fail("name", name.error);
  const description = cleanReadmeText("description", body.description);
  if (!description.ok) return fail("description", description.error);
  const category = body.category;
  if (typeof category !== "string" || !(CATEGORIES as readonly string[]).includes(category))
    return fail("category", "choose one of the categories");
  const tags = validateTags(category, body.tags ?? []);
  if (!tags.ok) return tags;

  const tagline = optText("tagline", body.tagline, EDIT_LIMITS.tagline);
  if (!tagline.ok) return tagline;
  const headquarters = optText("headquarters", body.headquarters, EDIT_LIMITS.headquarters);
  if (!headquarters.ok) return headquarters;

  let foundedYear: number | null = null;
  if (body.foundedYear != null && body.foundedYear !== "") {
    const n = Number(body.foundedYear);
    const max = new Date().getUTCFullYear();
    if (!Number.isInteger(n) || n < 1800 || n > max)
      return fail("foundedYear", `founded year must be a year between 1800 and ${max}`);
    foundedYear = n;
  }

  let pricingModel: string | null = null;
  if (body.pricingModel != null && body.pricingModel !== "") {
    if (!(PRICING_MODELS as readonly unknown[]).includes(body.pricingModel))
      return fail("pricingModel", "choose one of the pricing models");
    pricingModel = String(body.pricingModel);
  }

  const openSource = body.openSource;
  if (openSource !== null && openSource !== undefined && typeof openSource !== "boolean")
    return fail("openSource", "open source must be yes, no or unknown");

  const logo = optHttpUrl("logo", body.logo);
  if (!logo.ok) return logo;
  const regions = textList("regions", body.regions);
  if (!regions.ok) return regions;
  const services = textList("services", body.services);
  if (!services.ok) return services;

  const socialsIn = body.socials ?? {};
  if (!socialsIn || typeof socialsIn !== "object" || Array.isArray(socialsIn))
    return fail("socials", "socials must be an object");
  const socials: Partial<Record<SocialKey, string>> = {};
  for (const k of SOCIAL_KEYS) {
    const v = optHttpUrl(`socials.${k}`, (socialsIn as Record<string, unknown>)[k]);
    if (!v.ok) return v;
    if (v.value) socials[k] = v.value;
  }

  const bodyMd = body.bodyMd ?? "";
  if (typeof bodyMd !== "string") return fail("bodyMd", "body must be text");
  if (bodyMd.length > EDIT_LIMITS.bodyMd)
    return fail("bodyMd", `body must be at most ${EDIT_LIMITS.bodyMd} characters`);

  return {
    ok: true,
    value: {
      cloud: {
        name: name.value,
        description: description.value,
        category,
        tags: tags.value,
      },
      profile: {
        tagline: tagline.value,
        headquarters: headquarters.value,
        foundedYear,
        pricingModel,
        openSource: openSource ?? null,
        logo: logo.value,
        regions: regions.value,
        services: services.value,
        socials,
        bodyMd: normBody(bodyMd),
      },
    },
  };
}

/** CRLF to LF, no trailing whitespace: the form's textarea and the stored body compare equal. */
export function normBody(md: string): string {
  return md.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

const EMPTY_PROFILE: ProfileFields = {
  tagline: null,
  headquarters: null,
  foundedYear: null,
  pricingModel: null,
  openSource: null,
  logo: null,
  regions: [],
  services: [],
  socials: {},
  bodyMd: "",
};

/** Field names whose value differs (JSON comparison, so list order counts). */
function changedKeys<T extends object>(before: T, after: T): (keyof T)[] {
  return (Object.keys(after) as (keyof T)[]).filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])
  );
}

const pick = <T extends object>(o: T, keys: (keyof T)[]) =>
  Object.fromEntries(keys.map((k) => [k, o[k]]));

export type EditResult =
  | { status: 200; body: { ok: true; changed: boolean; dispatched?: boolean } }
  | { status: 400; body: { error: string; field: string } }
  | { status: 404 | 409; body: { error: string } };

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

export async function saveCloudEdit(
  slug: string,
  body: Record<string, unknown>,
  actor: string
): Promise<EditResult> {
  const valid = validateEdit(body);
  if (!valid.ok) return { status: 400, body: { error: valid.error, field: valid.field } };
  const next = valid.value;

  const cur = await loadCloudForEdit(slug);
  if (!cur) return { status: 404, body: { error: "Not found" } };
  const stale = {
    status: 409 as const,
    body: { error: "This cloud changed meanwhile, reload and try again" },
  };
  if (body.cloudUpdatedAt !== cur.updatedAt) return stale;
  const sentProfileTs =
    body.profileUpdatedAt == null || body.profileUpdatedAt === "" ? null : body.profileUpdatedAt;
  if (sentProfileTs !== (cur.profile?.updatedAt ?? null)) return stale;

  const curProfile: ProfileFields = cur.profile
    ? {
        tagline: cur.profile.tagline,
        headquarters: cur.profile.headquarters,
        foundedYear: cur.profile.foundedYear,
        pricingModel: cur.profile.pricingModel,
        openSource: cur.profile.openSource,
        logo: cur.profile.logo,
        regions: cur.profile.regions,
        services: cur.profile.services,
        socials: cur.profile.socials,
        bodyMd: normBody(cur.profile.bodyMd),
      }
    : EMPTY_PROFILE;
  const cloudChanged = changedKeys(cur.cloud, next.cloud);
  const profileChanged = changedKeys(curProfile, next.profile);
  if (!cloudChanged.length && !profileChanged.length) {
    return { status: 200, body: { ok: true, changed: false } };
  }

  const db = await getDb();
  const ts = now();
  const payload = JSON.stringify({
    slug,
    nonce: randomUUID().replaceAll("-", ""),
    profileCreated: !cur.profile && profileChanged.length > 0,
    previous: { ...pick(cur.cloud, cloudChanged), ...pick(curProfile, profileChanged) },
    next: { ...pick(next.cloud, cloudChanged), ...pick(next.profile, profileChanged) },
  });
  const guard = "EXISTS (SELECT 1 FROM audit_log WHERE payload = ?)";
  const p = next.profile;
  const profileArgs = [
    p.tagline,
    p.headquarters,
    p.foundedYear,
    p.pricingModel,
    p.openSource === null ? null : p.openSource ? 1 : 0,
    p.logo,
    JSON.stringify(p.regions),
    JSON.stringify(p.services),
    JSON.stringify(p.socials),
    p.bodyMd,
    ts,
  ];
  const profileCas = cur.profile
    ? {
        sql: "EXISTS (SELECT 1 FROM profiles WHERE cloud_id = ? AND updated_at = ?)",
        args: [cur.id, cur.profile.updatedAt],
      }
    : { sql: "NOT EXISTS (SELECT 1 FROM profiles WHERE cloud_id = ?)", args: [cur.id] };

  await db.batch(
    [
      {
        sql:
          "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)" +
          " SELECT ?, 'cloud.edit', 'cloud', ?, ?, ?" +
          ` WHERE EXISTS (SELECT 1 FROM clouds WHERE id = ? AND updated_at = ?) AND ${profileCas.sql}`,
        args: [actor, cur.id, payload, ts, cur.id, cur.updatedAt, ...profileCas.args],
      },
      ...(cloudChanged.length
        ? [
            {
              sql: `UPDATE clouds SET name = ?, description = ?, category = ?, updated_at = ? WHERE id = ? AND ${guard}`,
              args: [
                next.cloud.name,
                next.cloud.description,
                next.cloud.category,
                ts,
                cur.id,
                payload,
              ],
            },
            {
              sql: `DELETE FROM cloud_tags WHERE cloud_id = ? AND ${guard}`,
              args: [cur.id, payload],
            },
            ...next.cloud.tags.map((tag, position) => ({
              sql: `INSERT INTO cloud_tags (cloud_id, tag, position) SELECT ?, ?, ? WHERE ${guard}`,
              args: [cur.id, tag, position, payload],
            })),
          ]
        : []),
      ...(!profileChanged.length
        ? []
        : cur.profile
          ? [
              {
                sql:
                  "UPDATE profiles SET tagline = ?, headquarters = ?, founded_year = ?, pricing_model = ?," +
                  " open_source = ?, logo = ?, regions = ?, services = ?, socials = ?, body_md = ?," +
                  ` updated_at = ? WHERE cloud_id = ? AND ${guard}`,
                args: [...profileArgs, cur.id, payload],
              },
            ]
          : [
              {
                sql:
                  "INSERT INTO profiles (tagline, headquarters, founded_year, pricing_model, open_source," +
                  " logo, regions, services, socials, body_md, updated_at, cloud_id, status)" +
                  ` SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft' WHERE ${guard}`,
                args: [...profileArgs, cur.id, payload],
              },
            ]),
    ],
    "write"
  );
  const won = await db.execute({
    sql: "SELECT 1 FROM audit_log WHERE target_type = 'cloud' AND target_id = ? AND payload = ?",
    args: [cur.id, payload],
  });
  if (!won.rows.length) return stale;

  invalidate("clouds", "profiles");
  if (!cloudChanged.length) return { status: 200, body: { ok: true, changed: true } };
  // README.md / WATCHLIST.md are rendered from the database: re-render them.
  const dispatched = await dispatch("data-changed", {});
  return { status: 200, body: { ok: true, changed: true, dispatched } };
}
