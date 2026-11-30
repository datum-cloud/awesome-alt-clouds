import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertAdminAuthMode, assertAdminSiteOrigin } from "../db-guard";
import { adminLogins, classifyPath, handleAdminRequest, requireAdmin } from "./guard";
import { signSession } from "./session";
import { GET as callbackGET } from "../../pages/awesome/callback";
import { GET as loginGET } from "../../pages/awesome/login";
import { POST as logoutPOST } from "../../pages/api/awesome/logout";

const SITE = "https://www.alt-cloud.org";
const now = () => Math.floor(Date.now() / 1000);

function req(path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return new Request(`${SITE}${path}`, init);
}
const sessionFor = (login: string) => `admin_session=${signSession({ login, exp: now() + 600 })}`;

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", "s".repeat(40));
  vi.stubEnv("ADMIN_GITHUB_LOGINS", "Octo, ,Other");
  vi.stubEnv("DATA_ENV", "production");
  vi.stubEnv("ADMIN_AUTH_MODE", "");
  vi.stubEnv("GITHUB_OAUTH_CLIENT_ID", "cid");
  vi.stubEnv("GITHUB_OAUTH_CLIENT_SECRET", "csecret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("adminLogins", () => {
  it("is case-insensitive, trimmed, ignores empties; empty means nobody", () => {
    expect(adminLogins()).toEqual(["octo", "other"]);
    vi.stubEnv("ADMIN_GITHUB_LOGINS", " , ");
    expect(adminLogins()).toEqual([]);
    vi.stubEnv("ADMIN_GITHUB_LOGINS", "");
    expect(adminLogins()).toEqual([]);
  });
});

describe("requireAdmin (oauth mode)", () => {
  it("302 to login for pages without a cookie", () => {
    const r = requireAdmin({ request: req("/awesome/") }) as Response;
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/awesome/login");
  });
  it("requireAdmin 401 without cookie on api", () => {
    const r = requireAdmin({ request: req("/api/awesome/x") }) as Response;
    expect(r.status).toBe(401);
  });
  it("accepts an allowlisted session (case-insensitive)", () => {
    expect(
      requireAdmin({ request: req("/awesome/", { headers: { cookie: sessionFor("OCTO") } }) })
    ).toEqual({ login: "OCTO" });
  });
  it("requireAdmin 403 for non-allowlisted login", () => {
    const r = requireAdmin({
      request: req("/awesome/", { headers: { cookie: sessionFor("mallory") } }),
    }) as Response;
    expect(r.status).toBe(403);
  });
  it("403 for everyone when the allowlist is empty", () => {
    vi.stubEnv("ADMIN_GITHUB_LOGINS", "");
    const r = requireAdmin({
      request: req("/awesome/", { headers: { cookie: sessionFor("octo") } }),
    }) as Response;
    expect(r.status).toBe(403);
  });
  it("requireAdmin 403 on cross-origin POST, and on missing Origin", () => {
    const base = { method: "POST" };
    const cookie = sessionFor("octo");
    for (const origin of ["https://evil.example", "null", "https://www.alt-cloud.org.evil.com"]) {
      const r = requireAdmin({
        request: req("/api/awesome/x", { ...base, headers: { cookie, origin } }),
      }) as Response;
      expect(r.status).toBe(403);
    }
    const none = requireAdmin({
      request: req("/api/awesome/x", { ...base, headers: { cookie } }),
    }) as Response;
    expect(none.status).toBe(403);
  });
  it("allows same-origin POST; a spoofed Host does not change the site origin", () => {
    const cookie = sessionFor("octo");
    expect(
      requireAdmin({
        request: req("/api/awesome/x", { method: "POST", headers: { cookie, origin: SITE } }),
      })
    ).toEqual({ login: "octo" });
    const spoofed = new Request("https://evil.example/api/awesome/x", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
    });
    expect((requireAdmin({ request: spoofed }) as Response).status).toBe(403);
  });
  it("fails closed (503) without a valid SESSION_SECRET", () => {
    vi.stubEnv("SESSION_SECRET", "short");
    const r = requireAdmin({ request: req("/awesome/") }) as Response;
    expect(r.status).toBe(503);
    expect(["", undefined]).not.toContain(r.headers.get("location"));
  });
});

describe("requireAdmin (preview mode)", () => {
  const basic = (u: string, p = "pw") => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;
  beforeEach(() => {
    vi.stubEnv("ADMIN_AUTH_MODE", "preview");
    vi.stubEnv("DATA_ENV", "preview");
    vi.stubEnv("SESSION_SECRET", "");
  });
  it("preview mode uses basic-auth user as actor", () => {
    const r = requireAdmin({
      request: req("/awesome/", { headers: { authorization: basic("alice", "a:b") } }),
    });
    expect(r).toEqual({ login: "preview:alice" });
  });
  it("401 without or with a bad Authorization header; ignores other headers", () => {
    const cases: Record<string, string>[] = [
      {},
      { authorization: "Bearer x" },
      { authorization: basic("") },
      { authorization: basic("a\u0001b") },
      { authorization: "Basic !!!" },
      { "x-forwarded-user": "alice", "x-user": "alice" },
    ];
    for (const headers of cases) {
      const r = requireAdmin({ request: req("/awesome/", { headers }) }) as Response;
      expect(r.status).toBe(401);
    }
  });
  it("still checks Origin on POST", () => {
    const authorization = basic("alice");
    const bad = requireAdmin({
      request: req("/api/awesome/x", {
        method: "POST",
        headers: { authorization, origin: "https://evil.example" },
      }),
    }) as Response;
    expect(bad.status).toBe(403);
    expect(
      requireAdmin({
        request: req("/api/awesome/x", {
          method: "POST",
          headers: { authorization, origin: SITE },
        }),
      })
    ).toEqual({ login: "preview:alice" });
  });
  it("preview mode refused when DATA_ENV=production (request time and startup)", () => {
    vi.stubEnv("DATA_ENV", "production");
    const r = requireAdmin({
      request: req("/awesome/", { headers: { authorization: basic("alice") } }),
    }) as Response;
    expect(r.status).toBe(503);
    expect(() => assertAdminAuthMode("preview", "production")).toThrow();
    expect(() => assertAdminAuthMode("preview", undefined)).toThrow();
    expect(() => assertAdminAuthMode("preview", "PREVIEW")).not.toThrow();
    expect(() => assertAdminAuthMode("", "production")).not.toThrow();
  });
  it("an unknown ADMIN_AUTH_MODE fails closed", () => {
    vi.stubEnv("ADMIN_AUTH_MODE", "bogus");
    const r = requireAdmin({
      request: req("/awesome/", { headers: { authorization: basic("alice") } }),
    }) as Response;
    expect(r.status).toBe(503);
  });
});

describe("ADMIN_SITE_ORIGIN validation", () => {
  const post = (origin: string | null) =>
    requireAdmin({
      request: req("/api/awesome/x", {
        method: "POST",
        headers: { cookie: sessionFor("octo"), ...(origin === null ? {} : { origin }) },
      }),
    });
  const status = (r: unknown) => (r instanceof Response ? r.status : 200);

  it.each(["localhost:4321", "preview-foo.example:443", "javascript:x", "ftp://x.example"])(
    "invalid value %s: 503 on every admin request and startup refuses",
    (v) => {
      vi.stubEnv("DATA_ENV", "preview");
      vi.stubEnv("ADMIN_SITE_ORIGIN", v);
      expect(status(requireAdmin({ request: req("/awesome/") }))).toBe(503);
      expect(status(post("null"))).toBe(503);
      expect(() => assertAdminSiteOrigin(v, "preview")).toThrow();
    }
  );
  it("accepts https on preview and Origin must equal it", () => {
    vi.stubEnv("DATA_ENV", "preview");
    vi.stubEnv("ADMIN_SITE_ORIGIN", "https://ok.example/");
    expect(status(post("https://ok.example"))).toBe(200);
    expect(status(post(SITE))).toBe(403);
    expect(() => assertAdminSiteOrigin("https://ok.example", "preview")).not.toThrow();
  });
  it("http is rejected on production/preview, accepted on local/unset", () => {
    for (const env of ["production", "preview"]) {
      vi.stubEnv("DATA_ENV", env);
      vi.stubEnv("ADMIN_SITE_ORIGIN", "http://x.example");
      expect(() => assertAdminSiteOrigin("http://x.example", env)).toThrow();
      expect(status(requireAdmin({ request: req("/awesome/") }))).toBe(503);
    }
    for (const env of ["local", ""]) {
      vi.stubEnv("DATA_ENV", env);
      vi.stubEnv("ADMIN_SITE_ORIGIN", "http://x.example");
      expect(() => assertAdminSiteOrigin("http://x.example", env)).not.toThrow();
      expect(status(post("http://x.example"))).toBe(200);
    }
  });
  it("empty string is treated as unset", () => {
    vi.stubEnv("ADMIN_SITE_ORIGIN", "");
    expect(() => assertAdminSiteOrigin("", "production")).not.toThrow();
    expect(status(post(SITE))).toBe(200);
  });
  it("Origin: null is never accepted under any value", () => {
    for (const [env, v] of [
      ["production", ""],
      ["production", "https://elsewhere.example"],
      ["preview", "https://ok.example"],
      ["preview", "localhost:4321"],
      ["local", "http://localhost:4321"],
      ["local", "javascript:x"],
    ]) {
      vi.stubEnv("DATA_ENV", env);
      vi.stubEnv("ADMIN_SITE_ORIGIN", v);
      expect(status(post("null"))).not.toBe(200);
    }
  });
  it("production ignores a differing ADMIN_SITE_ORIGIN", () => {
    vi.stubEnv("DATA_ENV", "production");
    vi.stubEnv("ADMIN_SITE_ORIGIN", "https://evil.example");
    expect(status(post("https://evil.example"))).toBe(403);
    expect(status(post(SITE))).toBe(200);
  });
});

describe("classifyPath", () => {
  it.each(["/awesome/login", "/awesome/callback"])("%s is open", (p) =>
    expect(classifyPath(p)).toBe("open")
  );
  it.each([
    "/awesome/",
    "/awesome",
    "/awesome//login",
    "/awesome/login/",
    "/awesome/login/..",
    "/awesome/login/../x",
    "/awesome/%2e%2e/login",
    "/awesome/%6cogin",
    "/AWESOME/login",
    "/Awesome/Login",
    "/awesome%2Flogin",
    "/awesome/login%2F",
    "/awesome\\login",
    "/api/awesome/login",
    "/api/awesome/anything",
    "/x/../awesome/login/",
    "//awesome/x",
    "/awesome/callback/",
  ])("%s is protected", (p) => expect(classifyPath(p)).toBe("protected"));
  it.each(["/", "/list/", "/api/submissions", "/awesomeness"])("%s is public", (p) =>
    expect(classifyPath(p)).toBe("public")
  );
});

describe("handleAdminRequest (middleware logic)", () => {
  const ctx = (path: string, headers: Record<string, string> = {}) => ({
    request: req(path, { headers }),
    url: new URL(`${SITE}${path}`),
    locals: {} as Record<string, unknown>,
  });
  const next = vi.fn(
    async () => new Response("<html>ok</html>", { headers: { "content-type": "text/html" } })
  );
  beforeEach(() => next.mockClear());

  it("leaves public paths untouched", async () => {
    const r = await handleAdminRequest(ctx("/list/"), next);
    expect(r.headers.get("cache-control")).toBeNull();
    expect(next).toHaveBeenCalled();
  });
  it("redirects and 401s carry no-store and noindex; next is not called", async () => {
    const page = await handleAdminRequest(ctx("/awesome/"), next);
    expect(page.status).toBe(302);
    const api = await handleAdminRequest(ctx("/api/awesome/x"), next);
    expect(api.status).toBe(401);
    for (const r of [page, api]) {
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("x-robots-tag")).toMatch(/noindex/);
    }
    expect(next).not.toHaveBeenCalled();
  });
  it("authenticated requests reach next, locals.admin is set, headers added", async () => {
    const c = ctx("/awesome/", { cookie: sessionFor("octo") });
    const r = await handleAdminRequest(c, next);
    expect(next).toHaveBeenCalled();
    expect(c.locals.admin).toEqual({ login: "octo" });
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(r.headers.get("x-robots-tag")).toMatch(/noindex/);
  });
  it("login/callback skip auth but still get the headers", async () => {
    const r = await handleAdminRequest(ctx("/awesome/login"), next);
    expect(next).toHaveBeenCalled();
    expect(r.headers.get("cache-control")).toBe("private, no-store");
  });
  it("bypass attempts are protected", async () => {
    for (const p of ["/awesome//login", "/awesome/login/", "/AWESOME/x"]) {
      next.mockClear();
      const r = await handleAdminRequest(ctx(p), next);
      expect(r.status).toBe(302);
      expect(next).not.toHaveBeenCalled();
    }
  });
});

describe("login", () => {
  it("redirects to GitHub with scope read:user, a state cookie and a config-derived redirect_uri", () => {
    const res = loginGET({
      request: new Request("https://evil.example/awesome/login", {
        headers: { host: "evil.example" },
      }),
      url: new URL("https://evil.example/awesome/login"),
    } as never) as Response;
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(loc.searchParams.get("scope")).toBe("read:user");
    expect(loc.searchParams.get("client_id")).toBe("cid");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${SITE}/awesome/callback`);
    const state = loc.searchParams.get("state")!;
    expect(state.length).toBeGreaterThanOrEqual(43);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain(`=${state}`);
    for (const a of ["HttpOnly", "SameSite=Lax", "Secure"]) expect(cookie).toContain(a);
    expect(cookie).not.toContain("csecret");
  });
  it("503 when OAuth is not configured", () => {
    vi.stubEnv("GITHUB_OAUTH_CLIENT_ID", "");
    const res = loginGET({
      request: req("/awesome/login"),
      url: new URL(`${SITE}/awesome/login`),
    } as never) as Response;
    expect(res.status).toBe(503);
  });
});

describe("callback", () => {
  const stateCookie = "admin_oauth_state=STATE123";
  function cb(qs: string, cookie?: string) {
    const url = new URL(`${SITE}/awesome/callback?${qs}`);
    return callbackGET({
      request: new Request(url, { headers: cookie ? { cookie } : {} }),
      url,
    } as never) as Promise<Response>;
  }
  function mockGithub(login: string | null, calls: { url: string; init?: RequestInit }[] = []) {
    const f = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (u === "https://github.com/login/oauth/access_token")
        return new Response(JSON.stringify({ access_token: "gho_secret_token" }));
      if (u === "https://api.github.com/user")
        return login === null
          ? new Response("nope", { status: 500 })
          : new Response(JSON.stringify({ login }));
      throw new Error(`unexpected ${u}`);
    });
    vi.stubGlobal("fetch", f);
    return f;
  }

  it("callback rejects state mismatch (no GitHub call)", async () => {
    const f = mockGithub("octo");
    for (const [qs, cookie] of [
      ["code=c&state=OTHER", stateCookie],
      ["code=c&state=STATE123", undefined],
      ["code=c", stateCookie],
      ["state=STATE123", stateCookie],
      ["code=c&state=STATE1234", stateCookie],
    ] as const) {
      const r = await cb(qs, cookie);
      expect(r.status).toBe(400);
      expect(r.headers.get("set-cookie") ?? "").not.toContain("admin_session=ey");
    }
    expect(f).not.toHaveBeenCalled();
  });
  it("sets a session for an allowlisted login and redirects to /awesome/", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    mockGithub("Octo", calls);
    const r = await cb("code=abc&state=STATE123", stateCookie);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/awesome/");
    const cookies = r.headers.getSetCookie();
    const session = cookies.find((c) => c.startsWith("admin_session="))!;
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/SameSite=Lax/);
    expect(session).not.toContain("gho_secret_token");
    expect(cookies.some((c) => c.startsWith("admin_oauth_state=") && /Max-Age=0/.test(c))).toBe(
      true
    );
    // token exchange + user lookup; both with timeouts and the expected shape
    expect(calls[0].url).toBe("https://github.com/login/oauth/access_token");
    expect(calls[0].init?.method).toBe("POST");
    expect(calls[0].init?.signal).toBeDefined();
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.redirect_uri).toBe(`${SITE}/awesome/callback`);
    expect(body.code).toBe("abc");
    expect(calls[1].init?.signal).toBeDefined();
    expect(new Headers(calls[1].init?.headers).get("authorization")).toBe(
      "Bearer gho_secret_token"
    );
  });
  it("403 for a GitHub user not on the allowlist, no session", async () => {
    mockGithub("mallory");
    const r = await cb("code=abc&state=STATE123", stateCookie);
    expect(r.status).toBe(403);
    expect(r.headers.getSetCookie().some((c) => c.startsWith("admin_session="))).toBe(false);
  });
  it("fails closed when GitHub errors, times out or returns junk; never leaks the token", async () => {
    mockGithub(null);
    expect((await cb("code=abc&state=STATE123", stateCookie)).status).toBe(502);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom gho_secret_token");
      })
    );
    const r = await cb("code=abc&state=STATE123", stateCookie);
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain("gho_");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "bad_verification_code" })))
    );
    expect((await cb("code=abc&state=STATE123", stateCookie)).status).toBe(502);
  });
  it("ignores a user-supplied next/redirect param", async () => {
    mockGithub("octo");
    const r = await cb(
      "code=abc&state=STATE123&next=https://evil.example&redirect=//evil",
      stateCookie
    );
    expect(r.headers.get("location")).toBe("/awesome/");
  });
});

describe("logout", () => {
  it("clears the session cookie and redirects to login (303)", () => {
    const r = logoutPOST({ url: new URL(`${SITE}/api/awesome/logout`) } as never) as Response;
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/awesome/login");
    expect(r.headers.get("set-cookie")).toMatch(/admin_session=;.*Max-Age=0/);
  });
});
