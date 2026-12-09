import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "../db";
import { createTestDb, type TestDb } from "../data/test-db";
import { signSession } from "./session";

const evaluateMock = vi.fn<(id: number) => Promise<string>>(async () => "evaluated");
vi.mock("../intake/evaluate/evaluate-row", () => ({
  evaluateSubmissionRow: (id: number) => evaluateMock(id),
}));
const dispatchMock = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock("../intake/dispatch", () => ({
  dispatch: (...a: unknown[]) => dispatchMock(...a),
}));

import { POST as evaluatePOST } from "../../pages/api/awesome/evaluate";
import { POST as redispatchPOST } from "../../pages/api/awesome/redispatch";
import { POST as submissionPOST } from "../../pages/api/awesome/submissions/[id]";

const SITE = "https://www.alt-cloud.org";
let t: TestDb;
const KEYS = [
  "TURSO_DATABASE_URL",
  "DATA_ENV",
  "SESSION_SECRET",
  "ADMIN_EMAIL_DOMAINS",
  "INTAKE_RUNNER",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.SESSION_SECRET = "s".repeat(40);
  process.env.ADMIN_EMAIL_DOMAINS = "datum.net";
  process.env.INTAKE_RUNNER = "server";
  evaluateMock.mockClear();
  dispatchMock.mockClear();
  resetDb();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

const cookie = () =>
  `admin_session=${signSession({ sub: "jc:octo", email: "octo@datum.net", exp: Math.floor(Date.now() / 1000) + 600 })}`;
function req(path: string, body: unknown, origin: string | null = SITE) {
  const headers: Record<string, string> = { "content-type": "application/json", cookie: cookie() };
  if (origin) headers.origin = origin;
  return new Request(`${SITE}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
type Ctx<F extends (...a: never[]) => unknown> = Parameters<F>[0];

async function queued(): Promise<number> {
  const r = await t.client.execute(
    "INSERT INTO submissions (url, status, status_changed_at, evaluated_at) VALUES ('https://a.example/', 'queued', '2020-01-01T00:00:00Z', 'x') RETURNING id"
  );
  return Number(r.rows[0].id);
}

describe("POST /api/awesome/evaluate", () => {
  it("evaluates the queued rows of a table", async () => {
    await queued();
    await queued();
    const res = await evaluatePOST({
      request: req("/api/awesome/evaluate", { table: "submissions" }),
    } as unknown as Ctx<typeof evaluatePOST>);
    expect(res.status).toBe(200);
    expect((await res.json()).results).toHaveLength(2);
    expect(evaluateMock).toHaveBeenCalledTimes(2);
  });

  it("rejects an unknown table", async () => {
    const res = await evaluatePOST({
      request: req("/api/awesome/evaluate", { table: "clouds" }),
    } as unknown as Ctx<typeof evaluatePOST>);
    expect(res.status).toBe(400);
  });

  it("requires an admin and the site origin", async () => {
    const res = await evaluatePOST({
      request: req("/api/awesome/evaluate", { table: "submissions" }, "https://evil.example"),
    } as unknown as Ctx<typeof evaluatePOST>);
    expect(res.status).toBe(403);
    expect(evaluateMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/awesome/submissions/<id> action=evaluate", () => {
  it("runs the evaluation and answers the new status", async () => {
    const id = await queued();
    const res = await submissionPOST({
      request: req(`/api/awesome/submissions/${id}`, { action: "evaluate" }),
      params: { id: String(id) },
    } as unknown as Ctx<typeof submissionPOST>);
    expect(res.status).toBe(200);
    expect(evaluateMock).toHaveBeenCalledWith(id);
  });
});

describe("Re-dispatch in server mode", () => {
  it("is refused: nothing to dispatch when the server runs intake", async () => {
    const id = await queued();
    const res = await redispatchPOST({
      request: req("/api/awesome/redispatch", { table: "submissions", id }),
    } as unknown as Ctx<typeof redispatchPOST>);
    expect(res.status).toBe(409);
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});
