/**
 * ALTCHA: the bot check on the public forms, self-hosted (no third party). The server signs a
 * proof-of-work challenge with ALTCHA_HMAC_KEY (GET /api/altcha), the browser widget solves it
 * (well under a second) and sends base64 JSON {challenge, solution} in the form's `altcha` field;
 * the form API verifies it here. It makes mass submission expensive, not impossible: the rate
 * limits and the daily evaluation cap still apply behind it.
 */
import { createChallenge, randomInt, verifySolution, type Challenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { getDb } from "../db";

const ALGORITHM = "PBKDF2/SHA-256";
/** PBKDF2 iterations per attempt, and the counter range the browser must search. */
const COST = 1_000;
const COUNTER_MIN = 1_000;
const COUNTER_MAX = 3_000;
const DEFAULT_TTL_SECONDS = 10 * 60;

function hmacKey(): string {
  const key = process.env.ALTCHA_HMAC_KEY; // read at call time
  if (!key) throw new Error("ALTCHA_HMAC_KEY is not set");
  return key;
}

export async function createAltchaChallenge({
  ttlSeconds = DEFAULT_TTL_SECONDS,
}: { ttlSeconds?: number } = {}): Promise<Challenge> {
  return createChallenge({
    algorithm: ALGORITHM,
    cost: COST,
    counter: randomInt(COUNTER_MAX, COUNTER_MIN),
    deriveKey,
    expiresAt: Math.floor(Date.now() / 1000) + ttlSeconds,
    hmacSignatureSecret: hmacKey(),
  });
}

interface Payload {
  challenge: Challenge;
  solution: { counter: number; derivedKey: string };
}

function parse(raw: string): Payload | null {
  try {
    const p = JSON.parse(atob(raw)) as Partial<Payload> | null;
    if (!p || typeof p !== "object" || !p.challenge?.parameters || !p.solution) return null;
    return p as Payload;
  } catch {
    return null;
  }
}

/**
 * Fails closed: a missing key, malformed payload, bad signature, wrong solution, expired
 * challenge or a payload that was already used is a rejection. Each challenge (by its nonce)
 * is accepted once, recorded in `rate_limits` so every server instance sees it.
 */
export async function verifyAltcha(raw: string): Promise<boolean> {
  try {
    const key = process.env.ALTCHA_HMAC_KEY;
    if (!key || !raw) return false;
    const payload = parse(raw);
    if (!payload) return false;
    const result = await verifySolution({
      challenge: payload.challenge,
      solution: payload.solution,
      deriveKey,
      hmacSignatureSecret: key,
    });
    if (!result.verified) return false;
    const db = await getDb();
    const res = await db.execute({
      sql: "INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT DO NOTHING",
      args: [`altcha:${payload.challenge.parameters.nonce}`, "used"],
    });
    return res.rowsAffected === 1;
  } catch {
    return false;
  }
}
