import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as callbackGET } from "../../pages/admin/callback";
import { GET as loginGET } from "../../pages/admin/login";
import { FAKE_ISSUER, type FakeIdp, createFakeIdp } from "./fake-idp";
import { resetOidcCache } from "./oidc";
import { SESSION_TTL_SECONDS, readSession } from "./session";

const SITE = "https://www.alt-cloud.org";
let idp: FakeIdp;

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", "s".repeat(40));
  vi.stubEnv("DATA_ENV", "production");
  vi.stubEnv("ADMIN_AUTH_MODE", "");
  vi.stubEnv("ADMIN_OIDC_ISSUER", FAKE_ISSUER);
  vi.stubEnv("ADMIN_OIDC_CLIENT_ID", "cid");
  vi.stubEnv("ADMIN_OIDC_CLIENT_SECRET", "csecret");
  vi.stubEnv("ADMIN_EMAIL_DOMAINS", "");
  vi.stubEnv("ADMIN_OIDC_ALLOWED_GROUPS", "");
  idp = createFakeIdp("cid");
  vi.stubGlobal("fetch", idp.fetch);
  resetOidcCache();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * As in production: Astro has no allowedDomains, so it ignores the Host header when it builds
 * the URL (always http://localhost) and the public host is only in the Host header.
 */
async function login(host = "www.alt-cloud.org", search = ""): Promise<Response> {
  const url = new URL(`http://localhost/admin/login${search}`);
  return (await loginGET({
    request: new Request(url, { headers: { host } }),
    url,
  } as never)) as Response;
}

/** Run /admin/login and teach the fake IdP the nonce and PKCE challenge it sent. */
async function startLogin() {
  const res = await login();
  expect(res.status).toBe(302);
  const authorize = new URL(res.headers.get("location")!);
  idp.expect = {
    nonce: authorize.searchParams.get("nonce")!,
    challenge: authorize.searchParams.get("code_challenge")!,
  };
  const tx = res.headers.get("set-cookie")!.split(";")[0];
  return { authorize, state: authorize.searchParams.get("state")!, cookie: tx };
}

async function callback(qs: string, cookie?: string): Promise<Response> {
  const url = new URL(`${SITE}/admin/callback?${qs}`);
  const request = new Request(url, { headers: cookie ? { cookie } : {} });
  return (await callbackGET({ request, url } as never)) as Response;
}

/**
 * Change the first signature character. (The last base64url character carries
 * padding bits that decoding ignores, so changing it can leave the MAC intact.)
 */
function tamperSignature(cookie: string): string {
  const dot = cookie.lastIndexOf(".") + 1;
  const flipped = cookie[dot] === "A" ? "B" : "A";
  return cookie.slice(0, dot) + flipped + cookie.slice(dot + 1);
}

const sessionOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .find((c) => c.startsWith("admin_session="))
    ?.split(";")[0]
    .slice("admin_session=".length);

describe("GET /admin/login", () => {
  it("restarts on the canonical origin, without a cookie, when opened on another host", async () => {
    for (const host of ["evil.example", "alt-cloud.org", "localhost:4321"]) {
      const res = await login(host);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`${SITE}/admin/login?canonical=1`);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("restarts at most once, so a proxy that rewrites Host cannot cause a redirect loop", async () => {
    const res = await login("upstream.internal:3000", "?canonical=1");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain(`${FAKE_ISSUER}authorize`);
    expect(res.headers.get("set-cookie")).toMatch(/^admin_oidc_tx=/);
  });

  it("redirects to the authorize endpoint with PKCE, state, nonce and a config-derived redirect_uri", async () => {
    const res = await login();
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(`${FAKE_ISSUER}authorize`);
    const p = loc.searchParams;
    expect(p.get("response_type")).toBe("code");
    expect(p.get("client_id")).toBe("cid");
    expect(p.get("scope")).toBe("openid email profile");
    expect(p.get("redirect_uri")).toBe(`${SITE}/admin/callback`);
    expect(p.get("code_challenge_method")).toBe("S256");
    for (const k of ["state", "nonce", "code_challenge"]) {
      expect(p.get(k)!.length).toBeGreaterThanOrEqual(43);
    }
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^admin_oidc_tx=/);
    for (const a of ["HttpOnly", "SameSite=Lax", "Secure", "Path=/admin/callback", "Max-Age=600"])
      expect(cookie).toContain(a);
    // The verifier and the client secret never leave the server in the clear.
    expect(cookie).not.toContain("csecret");
    expect(res.headers.get("location")).not.toContain("csecret");
  });
  it("503 when the OIDC settings are incomplete or the issuer is not https", async () => {
    vi.stubEnv("ADMIN_OIDC_CLIENT_SECRET", "");
    expect((await login()).status).toBe(503);
    vi.stubEnv("ADMIN_OIDC_CLIENT_SECRET", "csecret");
    vi.stubEnv("ADMIN_OIDC_ISSUER", "http://idp.test/");
    expect((await login()).status).toBe(503);
  });
  it("503 under the retired GitHub mode", async () => {
    vi.stubEnv("ADMIN_AUTH_MODE", "oauth");
    expect((await login()).status).toBe(503);
  });
  it("502 when discovery fails, and the failure is not cached", async () => {
    idp.discoveryStatus = 500;
    expect((await login()).status).toBe(502);
    idp.discoveryStatus = 200;
    expect((await login()).status).toBe(302);
  });
  it("caches discovery between logins", async () => {
    await login();
    await login();
    const discoveries = idp.calls.filter((c) => c.url.endsWith("openid-configuration"));
    expect(discoveries).toHaveLength(1);
  });
});

describe("GET /admin/callback", () => {
  it("sets a 24h session for a staff member and redirects to /admin/", async () => {
    const { state, cookie } = await startLogin();
    const r = await callback(`code=abc&state=${state}`, cookie);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/admin/");
    const cookies = r.headers.getSetCookie();
    const session = cookies.find((c) => c.startsWith("admin_session="))!;
    for (const a of ["HttpOnly", "SameSite=Lax", "Secure", `Max-Age=${SESSION_TTL_SECONDS}`])
      expect(session).toContain(a);
    expect(readSession(sessionOf(r))).toEqual({ sub: "jc-user-1", email: "octo@datum.net" });
    expect(cookies.some((c) => c.startsWith("admin_oidc_tx=") && /Max-Age=0/.test(c))).toBe(true);
    expect(session).not.toContain("at_secret_token");
  });
  it("redeems the code with client_secret_basic, the PKCE verifier and the registered redirect_uri", async () => {
    const { state, cookie } = await startLogin();
    await callback(`code=abc&state=${state}`, cookie);
    const tokenCall = idp.calls.find((c) => c.url === `${FAKE_ISSUER}token`)!;
    const form = new URLSearchParams(tokenCall.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("abc");
    expect(form.get("redirect_uri")).toBe(`${SITE}/admin/callback`);
    expect(form.get("code_verifier")).toBeTruthy();
    expect(form.get("client_secret")).toBeNull();
    expect(tokenCall.headers.get("authorization")).toBe(
      `Basic ${Buffer.from("cid:csecret").toString("base64")}`
    );
  });
  it("400 for a missing, foreign or tampered transaction, or a state mismatch; JumpCloud is not called", async () => {
    const { state, cookie } = await startLogin();
    const before = idp.calls.length;
    const cases: [string, string | undefined][] = [
      [`code=abc&state=${state}`, undefined],
      [`code=abc&state=${state}`, "admin_oidc_tx=forged.value"],
      [`code=abc&state=${state}`, tamperSignature(cookie)],
      ["code=abc&state=other", cookie],
      ["code=abc", cookie],
    ];
    for (const [qs, c] of cases) {
      const r = await callback(qs, c);
      expect(r.status).toBe(400);
      expect(sessionOf(r)).toBeFalsy();
      // A forged callback must not cancel the user's own login in progress.
      expect(r.headers.getSetCookie().some((h) => h.startsWith("admin_oidc_tx="))).toBe(false);
    }
    expect(idp.calls.slice(before).some((c) => c.url.endsWith("/token"))).toBe(false);
    // ...so the real callback still completes afterwards.
    expect((await callback(`code=abc&state=${state}`, cookie)).status).toBe(302);
  });
  it("clears the transaction once it was used, even when the login then fails", async () => {
    const { state, cookie } = await startLogin();
    idp.plan = { status: 500 };
    const r = await callback(`code=abc&state=${state}`, cookie);
    expect(r.status).toBe(502);
    expect(r.headers.getSetCookie().some((h) => /^admin_oidc_tx=;.*Max-Age=0/.test(h))).toBe(true);
  });
  it("400 when the transaction cookie has expired", async () => {
    const { state, cookie } = await startLogin();
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000 });
    try {
      expect((await callback(`code=abc&state=${state}`, cookie)).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });
  it("400 when JumpCloud returns an error instead of a code", async () => {
    const { state, cookie } = await startLogin();
    const r = await callback(`error=access_denied&state=${state}`, cookie);
    expect(r.status).toBe(400);
  });
  it.each([
    ["wrong nonce", { claims: { nonce: "other" } }],
    ["wrong audience", { claims: { aud: "another-client" } }],
    ["wrong issuer", { claims: { iss: "https://evil.example/" } }],
    ["expired token (beyond 60 s skew)", { claims: { exp: Math.floor(Date.now() / 1000) - 120 } }],
    ["token signed by a key JumpCloud does not publish", { foreignKey: true }],
    ["unsigned token (alg: none)", { unsigned: true }],
    ["token endpoint 500", { status: 500 }],
    ["token endpoint unreachable", { fail: true }],
  ])("502 and no session: %s", async (_name, plan) => {
    const { state, cookie } = await startLogin();
    idp.plan = plan;
    const r = await callback(`code=abc&state=${state}`, cookie);
    expect(r.status).toBe(502);
    expect(sessionOf(r)).toBeFalsy();
    expect(await r.text()).not.toContain("at_secret_token");
  });
  it.each([
    ["another email domain", { email: "octo@evil.example" }],
    ["unverified email", { email_verified: false }],
    ["no email claim", { email: undefined }],
  ])("403 and no session: %s", async (_name, claims) => {
    const { state, cookie } = await startLogin();
    idp.plan = { claims };
    const r = await callback(`code=abc&state=${state}`, cookie);
    expect(r.status).toBe(403);
    expect(sessionOf(r)).toBeFalsy();
  });
  it("applies ADMIN_OIDC_ALLOWED_GROUPS", async () => {
    vi.stubEnv("ADMIN_OIDC_ALLOWED_GROUPS", "alt-cloud-admins");
    let { state, cookie } = await startLogin();
    idp.plan = { claims: { groups: ["eng"] } };
    expect((await callback(`code=abc&state=${state}`, cookie)).status).toBe(403);
    ({ state, cookie } = await startLogin());
    idp.plan = { claims: { groups: ["eng", "alt-cloud-admins"] } };
    expect((await callback(`code=abc&state=${state}`, cookie)).status).toBe(302);
  });
  it("ignores a user-supplied next/redirect param", async () => {
    const { state, cookie } = await startLogin();
    const r = await callback(
      `code=abc&state=${state}&next=https://evil.example&redirect=//evil`,
      cookie
    );
    expect(r.headers.get("location")).toBe("/admin/");
  });
  it("logs the outcome without codes or tokens", async () => {
    const warn = vi.mocked(console.warn);
    const { state, cookie } = await startLogin();
    await callback(`code=secret-code&state=${state}`, cookie);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain("[admin-login] ok sub=jc-user-1");
    expect(lines.join("\n")).not.toMatch(/secret-code|at_secret_token|csecret/);
  });
});
