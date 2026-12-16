import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertAdminAuthMode, assertAdminSiteOrigin } from "../db-guard";
import { classifyPath, handleAdminRequest, requireAdmin } from "./guard";
import { signSession } from "./session";
import { POST as logoutPOST } from "../../pages/api/awesome/logout";

// Login and callback (the JumpCloud flow) are tested in oidc-login.test.ts.
const SITE = "https://www.alt-cloud.org";
const now = () => Math.floor(Date.now() / 1000);

function req(path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return new Request(`${SITE}${path}`, init);
}
const sessionFor = (email: string) =>
  `admin_session=${signSession({ sub: `jc:${email}`, email, exp: now() + 600 })}`;

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", "s".repeat(40));
  vi.stubEnv("ADMIN_EMAIL_DOMAINS", "datum.net");
  vi.stubEnv("DATA_ENV", "production");
  vi.stubEnv("ADMIN_AUTH_MODE", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("requireAdmin (oidc mode)", () => {
  it("the retired GitHub mode refuses at request time (503) and at startup", () => {
    vi.stubEnv("ADMIN_AUTH_MODE", "oauth");
    const r = requireAdmin({
      request: req("/awesome/", { headers: { cookie: sessionFor("octo@datum.net") } }),
    }) as Response;
    expect(r.status).toBe(503);
    expect(() => assertAdminAuthMode("oauth", "production")).toThrow(/ADMIN_AUTH_MODE/);
    expect(() => assertAdminAuthMode("bogus", "production")).toThrow(/ADMIN_AUTH_MODE/);
    expect(() => assertAdminAuthMode("OIDC", "production")).not.toThrow();
  });
  it("re-checks the email domain on every request, so narrowing ADMIN_EMAIL_DOMAINS locks a live session out", () => {
    const cookie = sessionFor("octo@datum.net");
    vi.stubEnv("ADMIN_EMAIL_DOMAINS", "datum.io");
    const r = requireAdmin({ request: req("/awesome/", { headers: { cookie } }) }) as Response;
    expect(r.status).toBe(403);
  });
  it("rejects a pre-OIDC GitHub session cookie with a login redirect", () => {
    const r = requireAdmin({
      request: req("/awesome/", { headers: { cookie: "admin_session=eyJsb2dpbiI6Im9jdG8ifQ.x" } }),
    }) as Response;
    expect(r.status).toBe(302);
  });
  it("302 to login for pages without a cookie", () => {
    const r = requireAdmin({ request: req("/awesome/") }) as Response;
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/awesome/login");
  });
  it("requireAdmin 401 without cookie on api", () => {
    const r = requireAdmin({ request: req("/api/awesome/x") }) as Response;
    expect(r.status).toBe(401);
  });
  it("accepts a staff session (domain match is case-insensitive); the email is the actor", () => {
    expect(
      requireAdmin({
        request: req("/awesome/", { headers: { cookie: sessionFor("OCTO@Datum.net") } }),
      })
    ).toEqual({ login: "OCTO@Datum.net" });
  });
  it("requireAdmin 403 for a session from another domain", () => {
    const r = requireAdmin({
      request: req("/awesome/", { headers: { cookie: sessionFor("mallory@evil.example") } }),
    }) as Response;
    expect(r.status).toBe(403);
  });
  it("an empty ADMIN_EMAIL_DOMAINS falls back to datum.net, never to 'anyone'", () => {
    vi.stubEnv("ADMIN_EMAIL_DOMAINS", "");
    const ok = requireAdmin({
      request: req("/awesome/", { headers: { cookie: sessionFor("octo@datum.net") } }),
    });
    expect(ok).toEqual({ login: "octo@datum.net" });
    const r = requireAdmin({
      request: req("/awesome/", { headers: { cookie: sessionFor("mallory@evil.example") } }),
    }) as Response;
    expect(r.status).toBe(403);
  });
  it("requireAdmin 403 on cross-origin POST, and on missing Origin", () => {
    const base = { method: "POST" };
    const cookie = sessionFor("octo@datum.net");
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
    const cookie = sessionFor("octo@datum.net");
    expect(
      requireAdmin({
        request: req("/api/awesome/x", { method: "POST", headers: { cookie, origin: SITE } }),
      })
    ).toEqual({ login: "octo@datum.net" });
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
  const sha256 = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");
  beforeEach(() => {
    vi.stubEnv("ADMIN_AUTH_MODE", "preview");
    vi.stubEnv("DATA_ENV", "preview");
    vi.stubEnv("SESSION_SECRET", "");
    vi.stubEnv("ADMIN_PREVIEW_CREDENTIALS_SHA256", sha256("alice:pw"));
  });
  it("preview mode uses basic-auth user as actor", () => {
    vi.stubEnv("ADMIN_PREVIEW_CREDENTIALS_SHA256", sha256("alice:a:b"));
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
  it("checks the password itself, so a made-up Basic user never gets in", () => {
    for (const authorization of [basic("nobody", "wrong"), basic("alice", "wrong"), basic("bob")]) {
      const r = requireAdmin({
        request: req("/awesome/", { headers: { authorization } }),
      }) as Response;
      expect(r.status).toBe(401);
    }
  });
  it("a 401 asks the browser for the Basic credentials", () => {
    const r = requireAdmin({ request: req("/awesome/") }) as Response;
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toMatch(/^Basic realm="[^"]+"/);
  });
  it("without the credentials hash (or with a malformed one) the console fails closed", () => {
    for (const v of ["", "not-hex", sha256("alice:pw").slice(1)]) {
      vi.stubEnv("ADMIN_PREVIEW_CREDENTIALS_SHA256", v);
      const r = requireAdmin({
        request: req("/awesome/", { headers: { authorization: basic("alice") } }),
      }) as Response;
      expect(r.status).toBe(503);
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
        headers: { cookie: sessionFor("octo@datum.net"), ...(origin === null ? {} : { origin }) },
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
  it.each(["/awesome/login", "/awesome/callback", "/awesome/signed-out"])("%s is open", (p) =>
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
    "/api/awesome/submissions",
    "/x/../awesome/login/",
    "//awesome/x",
    "/awesome/callback/",
  ])("%s is protected", (p) => expect(classifyPath(p)).toBe("protected"));
  it.each(["/", "/list/", "/api/graduation-requests", "/awesomeness"])("%s is public", (p) =>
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
    const c = ctx("/awesome/", { cookie: sessionFor("octo@datum.net") });
    const r = await handleAdminRequest(c, next);
    expect(next).toHaveBeenCalled();
    expect(c.locals.admin).toEqual({ login: "octo@datum.net" });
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

describe("logout", () => {
  const logout = () =>
    logoutPOST({ url: new URL(`${SITE}/api/awesome/logout`) } as never) as Response;
  it("clears the session cookie and lands on the signed-out page, not login (303)", () => {
    const r = logout();
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/awesome/signed-out");
    expect(r.headers.get("set-cookie")).toMatch(/admin_session=;.*Max-Age=0/);
    expect(r.headers.get("set-cookie")).not.toMatch(/admin_signed_out=1/);
  });
  it("the signed-out page is open", () => {
    expect(classifyPath("/awesome/signed-out")).toBe("open");
  });
});

describe("logout (preview mode)", () => {
  const basic = `Basic ${Buffer.from("alice:pw").toString("base64")}`;
  beforeEach(() => {
    vi.stubEnv("ADMIN_AUTH_MODE", "preview");
    vi.stubEnv("DATA_ENV", "preview");
    vi.stubEnv(
      "ADMIN_PREVIEW_CREDENTIALS_SHA256",
      createHash("sha256").update("alice:pw", "utf8").digest("hex")
    );
  });
  it("sets the signed-out marker", () => {
    const r = logoutPOST({ url: new URL(`${SITE}/api/awesome/logout`) } as never) as Response;
    expect(r.headers.get("location")).toBe("/awesome/signed-out");
    expect(r.headers.get("set-cookie")).toMatch(/admin_signed_out=1;.*HttpOnly/);
  });
  it("with the marker, cached Basic credentials no longer open the console", () => {
    const headers = { authorization: basic, cookie: "admin_signed_out=1" };
    const page = requireAdmin({ request: req("/awesome/", { headers }) }) as Response;
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/awesome/signed-out");
    expect(page.headers.get("www-authenticate")).toBeNull();
    const api = requireAdmin({ request: req("/api/awesome/logout", { headers }) }) as Response;
    expect(api.status).toBe(401);
    expect(
      requireAdmin({ request: req("/awesome/", { headers: { authorization: basic } }) })
    ).toEqual({
      login: "preview:alice",
    });
  });
  it("login clears the marker and goes back to the console", async () => {
    const { GET } = await import("../../pages/awesome/login");
    const r = (await GET({ url: new URL(`${SITE}/awesome/login`) } as never)) as Response;
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/awesome/");
    expect(r.headers.get("set-cookie")).toMatch(/admin_signed_out=;.*Max-Age=0/);
  });
});
