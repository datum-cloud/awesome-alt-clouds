import { once } from "node:events";
import http from "node:http";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  CACHE_HTML,
  CACHE_IMMUTABLE,
  CACHE_OTHER,
  CACHE_SSR,
  CACHE_SSR_404,
  appendVary,
  contentTypeFor,
  dbEnvProblem,
  dynamicCacheControl,
  corsHeadersFor,
  errorBody,
  isAdminPath,
  isRouteOwnedCors,
  isRoutedToHandler,
  isPreviewEnv,
  pickEncoding,
  requestPathname,
  shouldCompress,
  staticCacheControl,
  staticCandidates,
  wrapDynamicResponse,
} from "./http.js";
import { assertAdminAuthMode, assertDbMatchesEnv } from "../src/lib/db-guard.ts";

describe("pickEncoding", () => {
  it("prefers br, then gzip, and respects q=0", () => {
    expect(pickEncoding("gzip, deflate, br")).toBe("br");
    expect(pickEncoding("gzip")).toBe("gzip");
    expect(pickEncoding("br;q=0, gzip")).toBe("gzip");
    expect(pickEncoding("identity")).toBeNull();
    expect(pickEncoding(undefined)).toBeNull();
  });
});

describe("requestPathname", () => {
  it("keeps the path and drops the query", () => {
    expect(requestPathname("/a/b?x=1")).toBe("/a/b");
    expect(requestPathname("//evil.example/x")).toBe("//evil.example/x");
    expect(requestPathname("http://host/p?q")).toBe("/p");
    expect(requestPathname(undefined)).toBe("/");
    expect(requestPathname("not a url")).toBeNull();
  });
});

describe("staticCandidates", () => {
  const root = "/app/dist/client";
  it("maps directory-style paths to index.html", () => {
    expect(staticCandidates(root, "/blog/")).toEqual([
      join(root, "blog", "index.html"),
      join(root, "blog") + ".html",
    ]);
    expect(staticCandidates(root, "/_astro/a.css")).toEqual([join(root, "_astro", "a.css")]);
  });
  it("rejects traversal, NUL bytes and malformed escapes", () => {
    expect(staticCandidates(root, "/../server/bundle.mjs")).toBeNull();
    expect(staticCandidates(root, "/%2e%2e/%2e%2e/etc/passwd")).toBeNull();
    expect(staticCandidates(root, "/a%00.html")).toBeNull();
    // admin paths never resolve to a static file
    for (const p of [
      "/awesome",
      "/awesome/",
      "/awesome/x.html",
      "/api/awesome/a",
      "/AWESOME/index",
      "/%61wesome/x",
    ])
      expect(staticCandidates(root, p)).toBeNull();
    expect(staticCandidates(root, "/%E0%A4%A")).toBeNull();
  });
});

describe("cache headers", () => {
  it("static: immutable assets, short HTML, an hour for the rest", () => {
    expect(staticCacheControl("/_astro/x.js", "text/javascript")).toBe(CACHE_IMMUTABLE);
    expect(staticCacheControl("/blog/", "text/html; charset=utf-8")).toBe(CACHE_HTML);
    expect(staticCacheControl("/favicon.svg", "image/svg+xml")).toBe(CACHE_OTHER);
  });
  it("dynamic: SWR for HTML 2xx, no-store for 404, never overrides the handler", () => {
    expect(dynamicCacheControl(200, "text/html", undefined)).toBe(CACHE_SSR);
    expect(CACHE_SSR_404).toBe("no-store");
    expect(dynamicCacheControl(404, "text/html; charset=utf-8", undefined)).toBe("no-store");
    expect(dynamicCacheControl(404, "application/json", undefined)).toBe("no-store");
    expect(dynamicCacheControl(200, "text/html", "public, max-age=1")).toBeNull();
    expect(dynamicCacheControl(200, "application/json", undefined)).toBeNull();
    expect(dynamicCacheControl(301, "text/html", undefined)).toBeNull();
  });
});

describe("preview cache headers (DATA_ENV=preview)", () => {
  const preview = { preview: true };
  it("static responses are private", () => {
    expect(staticCacheControl("/_astro/x.js", "text/javascript", preview)).toBe(
      "private, max-age=31536000, immutable"
    );
    expect(staticCacheControl("/blog/", "text/html", preview)).toBe("private, max-age=300");
    expect(staticCacheControl("/favicon.svg", "image/svg+xml", preview)).toBe(
      "private, max-age=3600"
    );
  });
  it("SSR responses are private, including an endpoint's own public header", () => {
    expect(dynamicCacheControl(200, "text/html", undefined, preview)).toBe(
      "private, max-age=300, stale-while-revalidate=3600"
    );
    expect(dynamicCacheControl(200, "application/json", "public, max-age=60", preview)).toBe(
      "private, max-age=60"
    );
    expect(dynamicCacheControl(200, "application/json", "no-store", preview)).toBeNull();
    expect(dynamicCacheControl(404, "text/html", undefined, preview)).toBe("no-store");
  });
  it("isPreviewEnv", () => {
    expect(isPreviewEnv({ DATA_ENV: "preview" })).toBe(true);
    expect(isPreviewEnv({ DATA_ENV: " preview " })).toBe(true);
    expect(isPreviewEnv({ DATA_ENV: "production" })).toBe(false);
    expect(isPreviewEnv({})).toBe(false);
  });
});

describe("dbEnvProblem (server startup guard)", () => {
  it("refuses an unknown INTAKE_RUNNER and accepts server, actions or unset", () => {
    const local = { TURSO_DATABASE_URL: "file:local.db" };
    const check = (extra) =>
      dbEnvProblem({ ...local, ...extra }, assertDbMatchesEnv, assertAdminAuthMode);
    expect(check({})).toBeNull();
    expect(check({ INTAKE_RUNNER: "server" })).toBeNull();
    expect(check({ INTAKE_RUNNER: " Actions " })).toBeNull();
    expect(check({ INTAKE_RUNNER: "both" })).toMatch(/INTAKE_RUNNER/);
  });

  it("passes a matching database and a local one", () => {
    expect(
      dbEnvProblem(
        {
          TURSO_DATABASE_URL: "libsql://alt-clouds-datum.turso.io",
          DATA_ENV: "production",
          TURSO_ORG: "datum",
        },
        assertDbMatchesEnv,
        assertAdminAuthMode
      )
    ).toBeNull();
    expect(
      dbEnvProblem({ TURSO_DATABASE_URL: "file:local.db" }, assertDbMatchesEnv, assertAdminAuthMode)
    ).toBeNull();
  });
  it("reports a mismatch or a missing URL in production/preview", () => {
    expect(
      dbEnvProblem(
        {
          TURSO_DATABASE_URL: "libsql://alt-clouds-pv-x-datum.turso.io",
          DATA_ENV: "production",
          TURSO_ORG: "datum",
        },
        assertDbMatchesEnv,
        assertAdminAuthMode
      )
    ).toMatch(/DATA_ENV=production/);
    expect(dbEnvProblem({ DATA_ENV: "preview" }, assertDbMatchesEnv, assertAdminAuthMode)).toMatch(
      /DATA_ENV=preview/
    );
  });
});

describe("admin auth startup guard", () => {
  const ok = {
    TURSO_DATABASE_URL: "libsql://alt-clouds-pv-x-datum.turso.io",
    TURSO_ORG: "datum",
  };
  it("refuses ADMIN_AUTH_MODE=preview unless DATA_ENV=preview", () => {
    for (const env of ["production", "", undefined, "local"]) {
      const problem = dbEnvProblem(
        { ...ok, DATA_ENV: env, ADMIN_AUTH_MODE: "preview", TURSO_DATABASE_URL: "file:x.db" },
        () => {},
        assertAdminAuthMode
      );
      expect(problem).toMatch(/ADMIN_AUTH_MODE=preview requires DATA_ENV=preview/);
    }
  });
  it("refuses to start on an invalid ADMIN_SITE_ORIGIN", () => {
    for (const v of ["localhost:4321", "javascript:x", "ftp://x.example"]) {
      expect(
        dbEnvProblem(
          { ...ok, DATA_ENV: "preview", ADMIN_SITE_ORIGIN: v },
          () => {},
          assertAdminAuthMode
        )
      ).toMatch(/ADMIN_SITE_ORIGIN/);
    }
    expect(
      dbEnvProblem(
        { ...ok, DATA_ENV: "preview", ADMIN_SITE_ORIGIN: "https://ok.example" },
        () => {},
        assertAdminAuthMode
      )
    ).toBeNull();
  });
  it("allows it on a preview (any case) and allows oauth mode anywhere", () => {
    expect(
      dbEnvProblem(
        { ...ok, DATA_ENV: "Preview", ADMIN_AUTH_MODE: " PREVIEW " },
        () => {},
        assertAdminAuthMode
      )
    ).toBeNull();
    expect(
      dbEnvProblem({ ...ok, DATA_ENV: "production" }, () => {}, assertAdminAuthMode)
    ).toBeNull();
  });
});

describe("admin paths and CORS", () => {
  it.each([
    "/awesome",
    "/awesome/",
    "/awesome/login",
    "/api/awesome/x",
    "/AWESOME/x",
    "/awesome%2Flogin",
    "/%61wesome/x",
    "//awesome/x",
    "/foo/../awesome/x",
    "/api/awesome%2fx",
    "/%zz",
  ])("%s is admin", (p) => expect(isAdminPath(p)).toBe(true));
  it.each(["/", "/clouds.json", "/awesomeness/", "/api/submissions", "/list/awesome"])(
    "%s is public",
    (p) => expect(isAdminPath(p)).toBe(false)
  );
  it("no wildcard ACAO on admin targets, wildcard elsewhere", () => {
    expect(corsHeadersFor("/awesome/?x=1")).toEqual({});
    expect(corsHeadersFor("/api/awesome/logout")).toEqual({});
    expect(corsHeadersFor("/clouds.json")).toEqual({ "Access-Control-Allow-Origin": "*" });
  });
  it("wrapDynamicResponse strips ACAO from admin responses, even an endpoint-set one", async () => {
    const base = await serve(
      astroLike(302, { location: "/awesome/login", "access-control-allow-origin": "*" }, [])
    );
    const res = await request(base + "/awesome/");
    expect(res.status).toBe(302);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("wrapDynamicResponse 5xx page on an admin path has no ACAO", async () => {
    const base = await serve((_req, res) => {
      res.statusCode = 500;
      res.end("x");
    });
    const res = await request(base + "/api/awesome/x");
    expect(res.status).toBe(500);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("route-owned CORS (/api/graduation-requests, for the browser extension)", () => {
  const G = "/api/graduation-requests";
  it("matches the endpoint under any spelling a router might fold, and nothing else", () => {
    for (const p of [
      G,
      `${G}/`,
      "/API/graduation-requests",
      "/api/graduation%2Drequests",
      "//api//graduation-requests",
      "/foo/../api/graduation-requests",
    ]) {
      expect(isRouteOwnedCors(p), p).toBe(true);
    }
    for (const p of [
      "/",
      "/clouds.json",
      "/api/submissions",
      `${G}/x`,
      `${G}x`,
      "/api/awesome/graduations/1",
      "/%zz",
    ]) {
      expect(isRouteOwnedCors(p), p).toBe(false);
    }
  });
  it("corsHeadersFor adds no wildcard for it, still a wildcard elsewhere", () => {
    expect(corsHeadersFor(`${G}?x=1`)).toEqual({});
    expect(corsHeadersFor("/api/submissions")).toEqual({ "Access-Control-Allow-Origin": "*" });
  });
  it("isRoutedToHandler keeps the 405 policy: only POST /api/* and OPTIONS for that one path", () => {
    expect(isRoutedToHandler("POST", "/api/submissions")).toBe(true);
    expect(isRoutedToHandler("POST", G)).toBe(true);
    expect(isRoutedToHandler("OPTIONS", G)).toBe(true);
    expect(isRoutedToHandler("OPTIONS", `${G}/`)).toBe(true);
    expect(isRoutedToHandler("OPTIONS", "/api/submissions")).toBe(false);
    expect(isRoutedToHandler("OPTIONS", "/")).toBe(false);
    expect(isRoutedToHandler("OPTIONS", "/api/awesome/submissions/1")).toBe(false);
    expect(isRoutedToHandler("OPTIONS", `${G}/x`)).toBe(false);
    expect(isRoutedToHandler("OPTIONS", "/API/graduation-requests")).toBe(false); // strict
    expect(isRoutedToHandler("OPTIONS", "/api/graduation%2Drequests")).toBe(false);
    expect(isRoutedToHandler("OPTIONS", "/foo/../api/graduation-requests")).toBe(false);
    expect(isRoutedToHandler("PUT", G)).toBe(false);
    expect(isRoutedToHandler("DELETE", G)).toBe(false);
    expect(isRoutedToHandler("PATCH", "/api/submissions")).toBe(false);
    expect(isRoutedToHandler("POST", "/clouds.json")).toBe(false);
    expect(isRoutedToHandler("GET", "/api/submissions")).toBe(false); // GET goes the static/SSR way
  });
  it("wrapDynamicResponse keeps the route's own origin-specific header and adds no wildcard", async () => {
    const ext = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const base = await serve(
      astroLike(204, { "access-control-allow-origin": ext, vary: "Origin" }, [])
    );
    const res = await request(base + G, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(ext);
    expect(res.headers.vary).toBe("Origin");
  });
  it("wrapDynamicResponse does not add the wildcard when the route granted nothing", async () => {
    const base = await serve(astroLike(204, { vary: "Origin" }, []));
    const res = await request(base + G, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("a 5xx replaced page on that path carries no wildcard either", async () => {
    const base = await serve((_req, res) => {
      res.statusCode = 500;
      res.end("x");
    });
    const res = await request(base + G, { method: "POST" });
    expect(res.status).toBe(500);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("other API paths still get the wildcard when the handler sets none", async () => {
    const base = await serve(astroLike(200, { "content-type": "application/json" }, ["{}"]));
    const res = await request(base + "/api/submissions", { method: "POST" });
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

describe("misc helpers", () => {
  it("contentTypeFor", () => {
    expect(contentTypeFor("a/b.woff2")).toBe("font/woff2");
    expect(contentTypeFor("a/b.HTML")).toMatch(/^text\/html/);
    expect(contentTypeFor("a/b.unknown")).toBe("application/octet-stream");
  });
  it("shouldCompress", () => {
    expect(shouldCompress({ status: 200, contentType: "text/html" })).toBe(true);
    expect(shouldCompress({ status: 200, contentType: "image/png" })).toBe(false);
    expect(shouldCompress({ status: 304, contentType: "text/html" })).toBe(false);
    expect(shouldCompress({ status: 200, contentType: "text/html", contentLength: "10" })).toBe(
      false
    );
    expect(shouldCompress({ status: 200, contentType: "text/html", contentEncoding: "br" })).toBe(
      false
    );
  });
  it("appendVary", () => {
    expect(appendVary(undefined, "Accept-Encoding")).toBe("Accept-Encoding");
    expect(appendVary("Cookie", "Accept-Encoding")).toBe("Cookie, Accept-Encoding");
    expect(appendVary("accept-encoding", "Accept-Encoding")).toBe("accept-encoding");
  });
  it("errorBody negotiates HTML vs text", () => {
    expect(errorBody(503, "text/html,*/*").contentType).toMatch(/^text\/html/);
    expect(errorBody(500, "*/*").body).toMatch(/^500 /);
  });
});

// --- wrapDynamicResponse against a real node:http server --------------------

let server;
afterEach(async () => {
  if (server) {
    server.close();
    await once(server, "close");
    server = undefined;
  }
});

/** Start a server whose "Astro handler" is `handler(req, res)`. */
async function serve(handler) {
  server = http.createServer((req, res) => {
    wrapDynamicResponse(req, res, {
      encoding: pickEncoding(req.headers["accept-encoding"]),
    });
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

/** Raw request (fetch would transparently decompress). */
function request(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on("error", reject);
    req.end();
  });
}

const BIG_HTML = "<!doctype html><p>" + "alt cloud ".repeat(2000) + "</p>";

/** Mimics @astrojs/node writeResponse: writeHead(status, headers), write chunks, end. */
function astroLike(status, headers, chunks) {
  return (_req, res) => {
    res.writeHead(status, headers);
    for (const chunk of chunks) res.write(chunk);
    res.end();
  };
}

describe("wrapDynamicResponse", () => {
  it("streams brotli and adds CORS, Vary and the SSR cache header", async () => {
    const base = await serve(
      astroLike(200, { "content-type": "text/html" }, [
        BIG_HTML.slice(0, 5000),
        BIG_HTML.slice(5000),
      ])
    );
    const res = await request(base, { headers: { "accept-encoding": "br" } });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["cache-control"]).toBe(CACHE_SSR);
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(brotliDecompressSync(res.body).toString()).toBe(BIG_HTML);
  });

  it("gzips when br is not accepted, and leaves the body alone with no encoding", async () => {
    const base = await serve(astroLike(200, { "content-type": "text/html" }, [BIG_HTML]));
    const gz = await request(base, { headers: { "accept-encoding": "gzip" } });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.body).toString()).toBe(BIG_HTML);
    const plain = await request(base);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body.toString()).toBe(BIG_HTML);
  });

  it("keeps an endpoint's own Cache-Control and CORS header", async () => {
    const base = await serve(
      astroLike(
        200,
        {
          "content-type": "application/json",
          "cache-control": "public, max-age=300",
          "access-control-allow-origin": "*",
        },
        [JSON.stringify({ x: "y".repeat(4000) })]
      )
    );
    const res = await request(base, { headers: { "accept-encoding": "br" } });
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.headers["content-encoding"]).toBe("br");
    expect(JSON.parse(brotliDecompressSync(res.body).toString()).x).toHaveLength(4000);
  });

  it("does not compress images or small bodies with a known length", async () => {
    const base = await serve(
      astroLike(200, { "content-type": "text/plain", "content-length": "5" }, ["hello"])
    );
    const res = await request(base, { headers: { "accept-encoding": "br" } });
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.toString()).toBe("hello");
  });

  it("HEAD reports the encoding the GET would use, without a body", async () => {
    const base = await serve(astroLike(200, { "content-type": "text/html" }, [BIG_HTML]));
    const res = await request(base, { method: "HEAD", headers: { "accept-encoding": "br" } });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.body.length).toBe(0);
  });

  it("replaces a 5xx (statusCode + end) with a no-store error page", async () => {
    const base = await serve((_req, res) => {
      res.statusCode = 500;
      res.end("Internal Server Error");
    });
    const res = await request(base, { headers: { accept: "text/html" } });
    expect(res.status).toBe(500);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.body.toString()).toMatch(/Something went wrong/);
  });

  it("replaces a 503 from writeHead(status, reason) and swallows later writes", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(503, "Server error", { "content-type": "text/html" });
      res.write("partial");
      res.end("rest");
    });
    const res = await request(base);
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("30");
    expect(res.headers["content-type"]).toMatch(/^text\/plain/);
    expect(res.body.toString()).toMatch(/^503 Temporarily unavailable/);
  });

  it("marks SSR responses private on a preview", async () => {
    server = http.createServer((req, res) => {
      wrapDynamicResponse(req, res, { encoding: null, preview: true });
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>hi</p>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const res = await request(`http://127.0.0.1:${server.address().port}`);
    expect(res.headers["cache-control"]).toBe("private, max-age=300, stale-while-revalidate=3600");
  });

  it("passes redirects through untouched (no SSR cache default)", async () => {
    const base = await serve(astroLike(301, { location: "/x/" }, []));
    const res = await request(base);
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe("/x/");
    expect(res.headers["cache-control"]).toBeUndefined();
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});
