/**
 * Test-only OpenID provider: discovery, JWKS and a token endpoint served through
 * a stubbed `fetch`, with ID tokens signed by a local RSA key. Not a test file
 * itself (no `.test.` in the name) so several test files can share it.
 */
import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";

export const FAKE_ISSUER = "https://idp.test/";
const KID = "test-key-1";

type Claims = Record<string, unknown>;
export interface TokenPlan {
  /** Extra or replacement claims; a key set to `undefined` is removed. */
  claims?: Claims;
  status?: number;
  /** Sign with a key the JWKS does not publish. */
  foreignKey?: boolean;
  /** Emit an unsigned token (`alg: none`). */
  unsigned?: boolean;
  /** The token endpoint throws (network error / timeout). */
  fail?: boolean;
}
export interface FakeIdp {
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  calls: { url: string; method: string; body: string; headers: Headers }[];
  /** Nonce and PKCE challenge the next token response must honour (from the authorize URL). */
  expect: { nonce?: string; challenge?: string };
  plan: TokenPlan;
  discoveryStatus: number;
}

const b64u = (v: Buffer | string) => Buffer.from(v).toString("base64url");

function sign(claims: Claims, key: KeyObject, unsigned: boolean): string {
  const header = unsigned ? { alg: "none", typ: "JWT" } : { alg: "RS256", typ: "JWT", kid: KID };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
  if (unsigned) return `${input}.`;
  const sig = createSign("RSA-SHA256").update(input).sign(key);
  return `${input}.${b64u(sig)}`;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function createFakeIdp(clientId: string): FakeIdp {
  const own = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const foreign = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...own.publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };

  const idp: FakeIdp = {
    calls: [],
    expect: {},
    plan: {},
    discoveryStatus: 200,
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? String(init.body) : "";
      idp.calls.push({ url, method, body, headers: new Headers(init?.headers) });

      if (url === `${FAKE_ISSUER}.well-known/openid-configuration`) {
        if (idp.discoveryStatus !== 200) return json({}, idp.discoveryStatus);
        return json({
          issuer: FAKE_ISSUER,
          authorization_endpoint: `${FAKE_ISSUER}authorize`,
          token_endpoint: `${FAKE_ISSUER}token`,
          jwks_uri: `${FAKE_ISSUER}jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url === `${FAKE_ISSUER}jwks`) return json({ keys: [jwk] });
      if (url === `${FAKE_ISSUER}token` && method === "POST") return token(body);
      throw new Error(`fake idp: unexpected ${method} ${url}`);
    },
  };

  function token(body: string): Response {
    const plan = idp.plan;
    if (plan.fail) throw new Error("network down at_secret_token");
    if (plan.status && plan.status !== 200) return json({ error: "server_error" }, plan.status);
    const form = new URLSearchParams(body);
    const verifier = form.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (idp.expect.challenge && challenge !== idp.expect.challenge) {
      return json({ error: "invalid_grant" }, 400);
    }
    const now = Math.floor(Date.now() / 1000);
    const claims: Claims = {
      iss: FAKE_ISSUER,
      aud: clientId,
      sub: "jc-user-1",
      email: "octo@datum.net",
      email_verified: true,
      iat: now,
      exp: now + 300,
      nonce: idp.expect.nonce,
    };
    for (const [k, v] of Object.entries(plan.claims ?? {})) {
      if (v === undefined) delete claims[k];
      else claims[k] = v;
    }
    const key = plan.foreignKey ? foreign.privateKey : own.privateKey;
    return json({
      access_token: "at_secret_token",
      token_type: "Bearer",
      expires_in: 300,
      id_token: sign(claims, key, plan.unsigned === true),
    });
  }

  return idp;
}
