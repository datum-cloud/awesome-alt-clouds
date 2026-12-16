// HTTP helpers for compute/server.js. Plain `node:` APIs only, so the same code
// runs under Bun (the image) and Node (vitest: compute/http.test.js).

import { extname, join, normalize, sep } from "node:path";
import { createBrotliCompress, createGzip, constants as zlib } from "node:zlib";

export const CORS_ORIGIN = "*";

/**
 * True for the admin console (/awesome/*) and its API (/api/awesome/*). Matched
 * on the lower-cased, percent-decoded path so odd spellings are caught too;
 * anything undecodable counts as admin (fail closed).
 */
export function isAdminPath(pathname) {
  let p = String(pathname ?? "");
  try {
    p = decodeURIComponent(p);
  } catch {
    return true;
  }
  p = p.toLowerCase().replace(/\\/g, "/");
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "..") out.pop();
    else if (seg !== "" && seg !== ".") out.push(seg);
  }
  p = `/${out.join("/")}`;
  return /^\/(api\/)?awesome(\/|$)/.test(p);
}

/**
 * The public endpoint the browser extension calls cross-origin. Its route answers CORS itself
 * (the extension origin from EXTENSION_ORIGINS, exactly, with `Vary: Origin`; nothing for any
 * other origin), so this server must neither add the `*` wildcard to it nor 405 its preflight.
 */
export const GRADUATION_API = "/api/graduation-requests";

/**
 * True when `pathname` is, under any spelling a router might fold to it (case, percent
 * encoding, dot segments, repeated or trailing slashes), the graduation endpoint. Deliberately
 * wider than the route match: a path that merely MIGHT reach the route gets no wildcard.
 */
export function isRouteOwnedCors(pathname) {
  let p = String(pathname ?? "");
  try {
    p = decodeURIComponent(p);
  } catch {
    return false; // undecodable: Astro will not route it either
  }
  p = p.toLowerCase().replace(/\\/g, "/");
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "..") out.pop();
    else if (seg !== "" && seg !== ".") out.push(seg);
  }
  return `/${out.join("/")}` === GRADUATION_API;
}

/**
 * Which non-GET/HEAD requests go to the Astro handler (everything else gets a 405):
 * POST under /api/*, and the CORS preflight (OPTIONS) for the graduation endpoint only,
 * spelled exactly (optionally with one trailing slash).
 */
export function isRoutedToHandler(method, pathname) {
  if (method === "POST") return pathname.startsWith("/api/");
  if (method === "OPTIONS") return pathname === GRADUATION_API || pathname === `${GRADUATION_API}/`;
  return false;
}

/** Response headers for CORS: the wildcard everywhere except the admin console and route-owned CORS. */
export function corsHeadersFor(target) {
  const pathname = requestPathname(target);
  if (pathname === null || isAdminPath(pathname) || isRouteOwnedCors(pathname)) return {};
  return { "Access-Control-Allow-Origin": CORS_ORIGIN };
}

export const CACHE_IMMUTABLE = "public, max-age=31536000, immutable";
export const CACHE_HTML = "public, max-age=300";
export const CACHE_OTHER = "public, max-age=3600";
/** SSR pages: fresh for 5 min, then a shared cache may serve stale while it revalidates. */
export const CACHE_SSR = "public, max-age=300, stale-while-revalidate=3600";
/** SSR 404s (unknown slug): never cached, so a cloud that is added shows up at once. */
export const CACHE_SSR_404 = "no-store";

export const COMPRESSIBLE =
  /^(text\/|application\/(json|javascript|xml|rss\+xml|manifest\+json)|image\/svg\+xml)/;
export const MIN_COMPRESS_BYTES = 1024;
/** Same brotli quality for static and dynamic bodies: a good ratio at low CPU. */
export const BROTLI_QUALITY = 5;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
};

export function contentTypeFor(path) {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Pick "br", "gzip" or null from an Accept-Encoding header (q=0 means no). */
export function pickEncoding(header) {
  const accepted = new Set();
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (name && !(q && Number(q.slice(2)) === 0)) accepted.add(name);
  }
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip")) return "gzip";
  return null;
}

/**
 * Path part of a request target ("/a//b?x" -> "/a//b"), or null if it is not
 * origin-form or absolute-form. Not `new URL(target, base)`: that reads "//x"
 * as a host.
 */
export function requestPathname(target) {
  const raw = target || "/";
  if (raw.startsWith("/")) return raw.split(/[?#]/, 1)[0];
  try {
    return new URL(raw).pathname;
  } catch {
    return null;
  }
}

/**
 * Candidate files under `root` for a request path, most specific first, or null
 * when the path is malformed or escapes `root`. Astro builds with
 * `format: "directory"`, so /foo and /foo/ map to foo/index.html.
 */
export function staticCandidates(root, pathname) {
  // Admin pages are dynamic and never static files (a prerendered /awesome/... file would be
  // served without the Astro-side session check and its no-store headers).
  if (isAdminPath(pathname)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const target = normalize(join(root, decoded));
  if (target !== root && !target.startsWith(root + sep)) return null;
  if (extname(target)) return [target];
  const index = join(target, "index.html");
  const bare = target.endsWith(sep) ? target.slice(0, -1) : target;
  return bare === root ? [index] : [index, `${bare}.html`];
}

/** True when the server runs a preview (DATA_ENV=preview). */
export function isPreviewEnv(env) {
  return String(env?.DATA_ENV ?? "").trim() === "preview";
}

/**
 * Previews sit behind basic auth on the load balancer, so a shared cache must
 * never store their responses: swap `public` for `private`.
 */
function forEnv(value, preview) {
  return preview ? value.replace(/\bpublic\b/i, "private") : value;
}

/**
 * The startup check for compute/server.js: null when TURSO_DATABASE_URL belongs
 * to DATA_ENV, else the reason. `assert` is `assertDbMatchesEnv` from
 * src/lib/db-guard.ts (passed in, so this file keeps plain `node:` imports).
 * A missing URL counts as a local one: refused for production and preview.
 */
export function dbEnvProblem(env, assert, assertAdmin) {
  try {
    assert(env.TURSO_DATABASE_URL ?? "", env.DATA_ENV, env.TURSO_ORG);
    assertAdmin(env.ADMIN_AUTH_MODE, env.DATA_ENV, env.ADMIN_SITE_ORIGIN);
    // Exactly one intake runner is live: anything but server/actions refuses to start.
    const runner = (env.INTAKE_RUNNER ?? "").trim().toLowerCase();
    if (runner !== "" && runner !== "actions" && runner !== "server") {
      throw new Error(`INTAKE_RUNNER must be 'server' or 'actions', got '${runner}'`);
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Cache-Control for a file served from dist/client. */
export function staticCacheControl(pathname, contentType, { preview = false } = {}) {
  if (pathname.startsWith("/_astro/")) return forEnv(CACHE_IMMUTABLE, preview);
  if (contentType.startsWith("text/html")) return forEnv(CACHE_HTML, preview);
  return forEnv(CACHE_OTHER, preview);
}

/**
 * Cache-Control for an SSR response, or null to leave it as it is. Endpoints
 * that set their own header keep it (on a preview, with `public` made
 * `private`); so do redirects and errors. A 404 is never cached.
 */
export function dynamicCacheControl(status, contentType, existing, { preview = false } = {}) {
  if (existing) {
    const value = String(existing);
    const adjusted = forEnv(value, preview);
    return adjusted === value ? null : adjusted;
  }
  if (status === 404) return CACHE_SSR_404;
  if (!(contentType ?? "").startsWith("text/html")) return null;
  if (status >= 200 && status < 300) return forEnv(CACHE_SSR, preview);
  return null;
}

export function shouldCompress({ status, contentType, contentEncoding, contentLength }) {
  if (status < 200 || status === 204 || status === 304) return false;
  if (contentEncoding) return false;
  if (!COMPRESSIBLE.test(contentType ?? "")) return false;
  if (contentLength !== undefined && contentLength !== null && contentLength !== "") {
    if (Number(contentLength) < MIN_COMPRESS_BYTES) return false;
  }
  return true;
}

export function createCompressor(encoding, sizeHint) {
  if (encoding === "br") {
    const params = { [zlib.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY };
    if (sizeHint) params[zlib.BROTLI_PARAM_SIZE_HINT] = sizeHint;
    return createBrotliCompress({ params });
  }
  return createGzip({ level: 6 });
}

/** Append `token` to a comma-separated header value unless it is already there. */
export function appendVary(existing, token) {
  const values = String(existing ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (values.some((v) => v === "*" || v.toLowerCase() === token.toLowerCase())) {
    return values.join(", ");
  }
  return [...values, token].join(", ");
}

/**
 * Minimal body for an SSR failure (typically: the database is unreachable and
 * nothing is cached yet). HTML for browsers, plain text for everything else.
 */
export function errorBody(status, accept) {
  const unavailable = status === 503;
  const title = unavailable ? "Temporarily unavailable" : "Something went wrong";
  const text = unavailable
    ? "alt-cloud.org is temporarily unavailable. Please try again in a minute."
    : "alt-cloud.org could not render this page. Please try again in a minute.";
  if (/text\/html/.test(accept ?? "")) {
    return {
      contentType: "text/html; charset=utf-8",
      body:
        `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<meta name="robots" content="noindex"><title>${title} | Alt Cloud</title>` +
        `<style>body{margin:0;min-height:100vh;display:grid;place-items:center;` +
        `background:#0b1020;color:#e6f4ee;font:16px/1.5 system-ui,sans-serif;padding:16px}` +
        `main{max-width:32rem}h1{font-size:1.5rem;margin:0 0 .5rem}a{color:#7ef0c0}</style>` +
        `</head><body><main><h1>${title}</h1><p>${text}</p>` +
        `<p><a href="/">Reload alt-cloud.org</a></p></main></body></html>\n`,
    };
  }
  return { contentType: "text/plain; charset=utf-8", body: `${status} ${title}\n${text}\n` };
}

function setHeaders(res, headers) {
  if (!headers) return;
  if (Array.isArray(headers)) {
    // [[name, value], ...] or the raw flat [name, value, name, value, ...] form.
    if (Array.isArray(headers[0])) {
      for (const [name, value] of headers) res.appendHeader(name, value);
    } else {
      for (let i = 0; i + 1 < headers.length; i += 2) res.appendHeader(headers[i], headers[i + 1]);
    }
    return;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) res.setHeader(name, value);
  }
}

/**
 * Wrap a node:http ServerResponse before handing it to the Astro handler.
 *
 * At the moment the handler commits its status and headers (writeHead, or the
 * first write/end), this:
 * - adds `Access-Control-Allow-Origin: *` (not on admin paths, where it is removed) and the SSR Cache-Control default
 *   (`private` instead of `public` when `preview`; `no-store` for a 404);
 * - compresses text bodies as a stream (brotli or gzip from `encoding`), so a
 *   1.5 MB page is never held in memory in full and bytes go out as Astro
 *   renders them;
 * - replaces any 5xx with a minimal error page and `Cache-Control: no-store`
 *   (R21: a cold start with the database down must answer, not hang or crash).
 *
 * Returns the wrapped `res` (patched in place, like the `compression` package).
 */
export function wrapDynamicResponse(req, res, { encoding, onServerError, preview = false } = {}) {
  const writeHead = res.writeHead.bind(res);
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  const isHead = req.method === "HEAD";
  /** null until committed; then "plain" | "compress" | "replaced". */
  let mode = null;
  let compressor = null;

  function commit() {
    if (mode) return;
    const status = res.statusCode;

    if (status >= 500) {
      mode = "replaced";
      onServerError?.(status);
      const { contentType, body } = errorBody(status, req.headers.accept);
      for (const name of res.getHeaderNames()) res.removeHeader(name);
      const headers = {
        ...corsHeadersFor(req.url),
        "Cache-Control": "no-store",
        "Content-Type": contentType,
        "Content-Length": String(Buffer.byteLength(body)),
      };
      if (status === 503) headers["Retry-After"] = "30";
      writeHead(status, headers);
      end(isHead ? undefined : body);
      return;
    }

    const cors = corsHeadersFor(req.url);
    if (!("Access-Control-Allow-Origin" in cors)) {
      // Admin console: never a cross-origin readable response, whatever the handler set.
      // Route-owned CORS (the extension API): the route's own header stays, no wildcard added.
      const pathname = requestPathname(req.url);
      if (pathname === null || !isRouteOwnedCors(pathname) || isAdminPath(pathname)) {
        res.removeHeader("access-control-allow-origin");
      }
    } else if (!res.hasHeader("access-control-allow-origin")) {
      res.setHeader("Access-Control-Allow-Origin", CORS_ORIGIN);
    }
    const contentType = String(res.getHeader("content-type") ?? "");
    const cacheControl = dynamicCacheControl(status, contentType, res.getHeader("cache-control"), {
      preview,
    });
    if (cacheControl) res.setHeader("Cache-Control", cacheControl);

    const compressible = shouldCompress({
      status,
      contentType,
      contentEncoding: res.getHeader("content-encoding"),
      contentLength: res.getHeader("content-length"),
    });
    if (compressible) {
      res.setHeader("Vary", appendVary(res.getHeader("vary"), "Accept-Encoding"));
    }
    if (compressible && encoding) {
      mode = "compress";
      const length = Number(res.getHeader("content-length")) || 0;
      res.setHeader("Content-Encoding", encoding);
      res.removeHeader("Content-Length");
      if (!isHead) {
        compressor = createCompressor(encoding, length);
        compressor.on("data", (chunk) => write(chunk));
        compressor.on("end", () => end());
        compressor.on("error", (err) => res.destroy(err));
      }
    } else {
      mode = "plain";
    }
    writeHead(status);
  }

  res.writeHead = function (status, reasonOrHeaders, maybeHeaders) {
    if (mode) return res;
    res.statusCode = status;
    let headers = reasonOrHeaders;
    if (typeof reasonOrHeaders === "string") {
      res.statusMessage = reasonOrHeaders;
      headers = maybeHeaders;
    }
    setHeaders(res, headers);
    commit();
    return res;
  };

  res.write = function (chunk, encodingOrCb, cb) {
    commit();
    if (mode === "replaced") return true;
    if (compressor) return compressor.write(chunk, encodingOrCb, cb);
    return write(chunk, encodingOrCb, cb);
  };

  res.end = function (chunk, encodingOrCb, cb) {
    if (typeof chunk === "function") {
      cb = chunk;
      chunk = undefined;
      encodingOrCb = undefined;
    } else if (typeof encodingOrCb === "function") {
      cb = encodingOrCb;
      encodingOrCb = undefined;
    }
    commit();
    if (mode === "replaced") return res;
    if (compressor) {
      if (cb) res.once("finish", cb);
      if (chunk !== undefined && chunk !== null) compressor.end(chunk, encodingOrCb);
      else compressor.end();
      return res;
    }
    return end(chunk, encodingOrCb, cb);
  };

  return res;
}
