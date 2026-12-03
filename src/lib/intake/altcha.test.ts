import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { solveChallenge, type Challenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "../db";
import { createTestDb } from "../data/test-db";
import { createAltchaChallenge, verifyAltcha } from "./altcha";
import { GET } from "../../pages/api/altcha";

const KEYS = ["TURSO_DATABASE_URL", "DATA_ENV", "ALTCHA_HMAC_KEY"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  const t = await createTestDb();
  process.env.TURSO_DATABASE_URL = t.url;
  delete process.env.DATA_ENV;
  process.env.ALTCHA_HMAC_KEY = "k".repeat(64);
  resetDb();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetDb();
});

/** What the widget puts in the form's `altcha` field: base64 JSON {challenge, solution}. */
async function solved(challenge: Challenge): Promise<string> {
  const solution = await solveChallenge({ challenge, deriveKey });
  if (!solution) throw new Error("could not solve");
  return btoa(JSON.stringify({ challenge, solution }));
}

describe("ALTCHA (self-hosted proof of work, no third party)", () => {
  it("a solved challenge verifies", async () => {
    expect(await verifyAltcha(await solved(await createAltchaChallenge()))).toBe(true);
  });

  it("a payload verifies only once (no replay)", async () => {
    const payload = await solved(await createAltchaChallenge());
    expect(await verifyAltcha(payload)).toBe(true);
    expect(await verifyAltcha(payload)).toBe(false);
  });

  it("a challenge signed with another key is refused", async () => {
    const challenge = await createAltchaChallenge();
    process.env.ALTCHA_HMAC_KEY = "z".repeat(64);
    expect(await verifyAltcha(await solved(challenge))).toBe(false);
  });

  it("an expired challenge is refused", async () => {
    const challenge = await createAltchaChallenge({ ttlSeconds: -1 });
    expect(await verifyAltcha(await solved(challenge))).toBe(false);
  });

  it("a wrong solution is refused", async () => {
    const challenge = await createAltchaChallenge();
    const payload = JSON.parse(atob(await solved(challenge)));
    payload.solution.counter += 1;
    expect(await verifyAltcha(btoa(JSON.stringify(payload)))).toBe(false);
  });

  it.each(["", "not base64 !!", btoa("{}"), btoa("null")])("garbage %j is refused", async (raw) => {
    expect(await verifyAltcha(raw)).toBe(false);
  });

  it("fails closed without a key", async () => {
    const payload = await solved(await createAltchaChallenge());
    delete process.env.ALTCHA_HMAC_KEY;
    expect(await verifyAltcha(payload)).toBe(false);
    await expect(createAltchaChallenge()).rejects.toThrow(/ALTCHA_HMAC_KEY/);
  });
});

describe("GET /api/altcha", () => {
  const get = () => GET({ request: new Request("https://x/api/altcha") } as never);

  it("returns a fresh, uncacheable PBKDF2 challenge", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = (await res.json()) as Challenge;
    expect(body.parameters.algorithm).toBe("PBKDF2/SHA-256");
    expect(body.signature).toBeTruthy();
    expect(body.parameters.expiresAt).toBeGreaterThan(Date.now() / 1000);
  });

  it("answers 503 when the key is missing (forms then cannot be sent)", async () => {
    delete process.env.ALTCHA_HMAC_KEY;
    expect((await get()).status).toBe(503);
  });
});

describe("the public forms use ALTCHA, never a third-party check", () => {
  it.each([
    "src/pages/awesome/submit/index.astro",
    "src/pages/graduate/[slug].astro",
    "src/components/WatchlistEvidenceForm.astro",
  ])("%s renders the widget and sends its payload", (f) => {
    const src = readFileSync(f, "utf8");
    expect(src).toContain("<AltchaWidget");
    expect(src).toContain("altchaPayload(form)");
    expect(src).toMatch(/\baltcha,/);
  });

  it("nothing under src/ or compute/ loads Turnstile", () => {
    const hits = execSync(
      "grep -rli --exclude=altcha.test.ts 'turnstile\\|challenges.cloudflare' src compute || true",
      { encoding: "utf8" }
    ).trim();
    expect(hits).toBe("");
  });
});
