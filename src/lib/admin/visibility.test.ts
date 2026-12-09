import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { clearCache } from "../data/cache";
import { getClouds, loadClouds } from "../data/clouds";
import { createTestDb, type TestDb } from "../data/test-db";
import { signSession } from "./session";

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST } from "../../pages/api/awesome/submissions/[id]";
import { getSubmissionDetail, listSubmissions } from "./queries";

const SITE = "https://www.alt-cloud.org";
let t: TestDb;
const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "SESSION_SECRET", "ADMIN_EMAIL_DOMAINS"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.SESSION_SECRET = "s".repeat(40);
  process.env.ADMIN_EMAIL_DOMAINS = "datum.net";
  dispatchMock.mockReset();
  dispatchMock.mockResolvedValue(true);
  resetDb();
  clearCache();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
  clearCache();
});

function call(id: number, action: string) {
  const request = new Request(`${SITE}/api/awesome/submissions/${id}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: SITE,
      cookie: `admin_session=${signSession({ sub: "jc:octo", email: "octo@datum.net", exp: Math.floor(Date.now() / 1000) + 600 })}`,
    },
    body: JSON.stringify({ action }),
  });
  return POST({ request, params: { id: String(id) } } as unknown as Parameters<typeof POST>[0]);
}

/** An approved submission linked to its listed cloud. */
async function approved(slug = "acme"): Promise<{ sid: number; cloudId: number }> {
  const c = await t.client.execute({
    sql: "INSERT INTO clouds (slug, name, url, description, score, category) VALUES (?, ?, ?, 'Hosts things.', 3, 'Service Clouds') RETURNING id",
    args: [slug, `${slug} Cloud`, `https://${slug}.example/`],
  });
  const cloudId = Number(c.rows[0].id);
  const s = await t.client.execute({
    sql: "INSERT INTO submissions (url, name, score, status, cloud_id, evaluated_at) VALUES (?, ?, 3, 'approved', ?, '2026-12-01T00:00:00Z') RETURNING id",
    args: [`https://${slug}.example/`, `${slug} Cloud`, cloudId],
  });
  return { sid: Number(s.rows[0].id), cloudId };
}
const hiddenOf = async (cloudId: number) =>
  Number(
    (await t.client.execute({ sql: "SELECT hidden FROM clouds WHERE id = ?", args: [cloudId] }))
      .rows[0].hidden
  );
const audit = async () =>
  (
    await t.client.execute("SELECT action, target_type, target_id FROM audit_log ORDER BY id")
  ).rows.map((r) => `${r.action} ${r.target_type} ${r.target_id}`);

describe("hidden clouds", () => {
  it("a new cloud is published by default", async () => {
    const { cloudId } = await approved();
    expect(await hiddenOf(cloudId)).toBe(0);
  });

  it("the public list leaves hidden clouds out; duplicate checks still see them", async () => {
    await approved("acme");
    const { cloudId } = await approved("beta");
    await t.client.execute({ sql: "UPDATE clouds SET hidden = 1 WHERE id = ?", args: [cloudId] });
    expect((await getClouds()).map((c) => c.slug)).toEqual(["acme"]);
    expect((await loadClouds(t.client)).map((c) => c.slug)).toEqual(["acme"]);
    expect((await loadClouds(t.client, { includeHidden: true })).map((c) => c.slug).sort()).toEqual(
      ["acme", "beta"]
    );
  });

  it("the intake duplicate checks pass includeHidden", () => {
    for (const f of ["src/lib/intake/duplicates.ts", "src/lib/intake/evaluate/evaluate-row.ts"]) {
      expect(readFileSync(f, "utf8")).toContain("includeHidden: true");
    }
  });

  it("graduation never targets a hidden cloud", () => {
    for (const f of ["src/pages/graduate/[slug].astro", "src/pages/api/graduation-requests.ts"]) {
      expect(readFileSync(f, "utf8")).toContain("unverified = 1 AND hidden = 0");
    }
  });
});

describe("POST unpublish / publish on an approved submission", () => {
  it("unpublish hides the cloud at once, audits it and asks for a README sync", async () => {
    const { sid, cloudId } = await approved();
    expect((await getClouds()).length).toBe(1); // warm the cache
    const res = await call(sid, "unpublish");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, hidden: true, changed: true });
    expect(await hiddenOf(cloudId)).toBe(1);
    expect(await getClouds()).toEqual([]);
    expect(await audit()).toEqual([`cloud.unpublish cloud ${cloudId}`]);
    expect(dispatchMock).toHaveBeenCalledWith("data-changed", {});
  });

  it("publish brings it back", async () => {
    const { sid, cloudId } = await approved();
    await call(sid, "unpublish");
    const res = await call(sid, "publish");
    expect(await res.json()).toMatchObject({ ok: true, hidden: false, changed: true });
    expect(await hiddenOf(cloudId)).toBe(0);
    expect((await getClouds()).map((c) => c.slug)).toEqual(["acme"]);
    expect(await audit()).toEqual([
      `cloud.unpublish cloud ${cloudId}`,
      `cloud.publish cloud ${cloudId}`,
    ]);
  });

  it("repeating it is a no-op: no write, no audit row, no dispatch", async () => {
    const { sid } = await approved();
    await call(sid, "unpublish");
    dispatchMock.mockClear();
    const res = await call(sid, "unpublish");
    expect(await res.json()).toMatchObject({ ok: true, hidden: true, changed: false });
    expect((await audit()).length).toBe(1);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("refuses a submission that is not approved", async () => {
    const s = await t.client.execute(
      "INSERT INTO submissions (url, score, status, evaluated_at) VALUES ('https://x.example/', 3, 'evaluated', '2026-12-01T00:00:00Z') RETURNING id"
    );
    const res = await call(Number(s.rows[0].id), "unpublish");
    expect(res.status).toBe(409);
    expect(await audit()).toEqual([]);
  });

  it("refuses an approved submission whose cloud is gone", async () => {
    const s = await t.client.execute(
      "INSERT INTO submissions (url, score, status, evaluated_at) VALUES ('https://x.example/', 3, 'approved', '2026-12-01T00:00:00Z') RETURNING id"
    );
    expect((await call(Number(s.rows[0].id), "unpublish")).status).toBe(409);
  });
});

describe("admin views show the cloud's visibility", () => {
  it("the list and the detail carry cloudHidden (null without a cloud)", async () => {
    const { sid, cloudId } = await approved();
    await t.client.execute({ sql: "UPDATE clouds SET hidden = 1 WHERE id = ?", args: [cloudId] });
    await t.client.execute(
      "INSERT INTO submissions (url, status, evaluated_at) VALUES ('https://q.example/', 'queued', '2026-12-01T00:00:00Z')"
    );
    const { items } = await listSubmissions(null, 1);
    expect(items.find((i) => i.id === sid)?.cloudHidden).toBe(true);
    expect(items.find((i) => i.id !== sid)?.cloudHidden).toBeNull();
    expect((await getSubmissionDetail(sid))?.cloudHidden).toBe(true);
  });

  it("both submission pages offer Unpublish / Publish", () => {
    for (const f of [
      "src/pages/awesome/submissions/index.astro",
      "src/pages/awesome/submissions/[id].astro",
    ]) {
      const src = readFileSync(f, "utf8");
      expect(src).toContain('"unpublish"');
      expect(src).toContain('"publish"');
    }
  });
});
