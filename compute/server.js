// HTTP server for the Datum Compute unikernel image (Bun; no shell, no Node).
//
// The image holds dist/client (static assets and prerendered pages), the Astro
// SSR handler bundled into dist/server/bundle.mjs (compute/bundle.js), and this
// file. Pages that read Turso (/, /list/, /<slug>/, clouds.json, llms.txt, ...)
// are rendered by the handler at request time.
//
// - Listens on HOST (default "::"): Datum networks are IPv6 only, and an
//   IPv4-only socket starts but never answers. PORT defaults to 3000.
// - POST /api/* goes straight to the Astro handler, as does OPTIONS /api/graduation-requests
//   (the extension's CORS preflight); every other method gets 405.
// - GET/HEAD first try a file in dist/client (`format: "directory"`, so /foo and
//   /foo/ map to foo/index.html). Everything else goes to the Astro handler
//   (@astrojs/node `mode: "middleware"`, through node:http).
// - Text responses are compressed with brotli or gzip, whichever the client
//   accepts. Static bodies are compressed once and cached in memory (dist/ never
//   changes while the instance runs). SSR bodies are compressed as a stream.
// - Cache-Control: /_astro/* immutable; static HTML 5 min; SSR HTML 5 min plus
//   stale-while-revalidate (endpoints set their own); SSR 404s no-store. With
//   DATA_ENV=preview every `public` becomes `private` (previews are behind auth).
// - Every response carries `Access-Control-Allow-Origin: *`, so clouds.json and
//   llms.txt stay readable from other origins, EXCEPT the admin console
//   (/awesome/*, /api/awesome/*), which never gets a CORS header, and
//   /api/graduation-requests, whose route sets its own origin-specific CORS headers
//   (never overwritten, no wildcard added).
// - A 5xx from the handler (e.g. the database is unreachable and nothing is
//   cached yet) becomes a minimal error page; one request's failure never stops
//   the process.
// - No access control here: basic auth is on the load balancer
//   (`datumctl alb auth set`), checked by Envoy at the edge.
//
// Runtime env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, DATA_ENV, TURSO_ORG. The
// database itself is opened by src/lib/db.ts on the first query, but the
// env/database guard (src/lib/db-guard.ts) runs here before listening: a
// production instance pointed at a preview database (or the reverse) exits 1,
// as does ADMIN_AUTH_MODE=preview outside DATA_ENV=preview.

import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, gzipSync, constants as zlib } from "node:zlib";
import {
  BROTLI_QUALITY,
  COMPRESSIBLE,
  corsHeadersFor,
  MIN_COMPRESS_BYTES,
  contentTypeFor,
  dbEnvProblem,
  isPreviewEnv,
  isRoutedToHandler,
  pickEncoding,
  requestPathname,
  staticCacheControl,
  staticCandidates,
  wrapDynamicResponse,
} from "./http.js";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "::";

// In the image this file sits next to dist/; in the repo it is compute/server.js.
const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = existsSync(join(HERE, "dist")) ? HERE : join(HERE, "..");
const CLIENT_DIR = join(APP_DIR, "dist", "client");
const BUNDLE = join(APP_DIR, "dist", "server", "bundle.mjs");
const ENTRY = existsSync(BUNDLE) ? BUNDLE : join(APP_DIR, "dist", "server", "entry.mjs");
// The guard bundled by compute/bundle.js, or the TypeScript source in the repo (Bun runs it).
const GUARD_BUNDLE = join(APP_DIR, "dist", "server", "db-guard.mjs");
const GUARD = existsSync(GUARD_BUNDLE) ? GUARD_BUNDLE : join(APP_DIR, "src", "lib", "db-guard.ts");
const PREVIEW = isPreviewEnv(process.env);
// The intake scheduler bundled by compute/bundle.js, or its TypeScript source in the repo.
const SCHEDULER_BUNDLE = join(APP_DIR, "dist", "server", "intake-scheduler.mjs");
const SCHEDULER = existsSync(SCHEDULER_BUNDLE)
  ? SCHEDULER_BUNDLE
  : join(APP_DIR, "src", "lib", "intake", "scheduler.ts");

/** Stop caching compressed static bodies past this many bytes (the rootfs is in memory). */
const MAX_CACHE_BYTES = 64 * 1024 * 1024;

// Log, never exit: one bad request (or a late DB rejection) must not take the
// instance down. Astro installs its own unhandledRejection logger as well.
process.on("uncaughtException", (err) => console.error("[server] uncaught exception:", err));
process.on("unhandledRejection", (err) => console.error("[server] unhandled rejection:", err));

const { assertDbMatchesEnv, assertAdminAuthMode } = await import(pathToFileURL(GUARD).href);
const dbProblem = dbEnvProblem(process.env, assertDbMatchesEnv, assertAdminAuthMode);
if (dbProblem) {
  console.error(`[server] refusing to start: ${dbProblem}`);
  process.exit(1);
}

const { handler } = await import(pathToFileURL(ENTRY).href);

// --- static files ----------------------------------------------------------

const compressed = new Map(); // "<encoding>:<path>" -> Promise<Buffer>
let compressedBytes = 0;

function compressStatic(encoding, path) {
  const key = `${encoding}:${path}`;
  const hit = compressed.get(key);
  if (hit) return hit;
  const result = readFile(path).then((bytes) =>
    encoding === "br"
      ? brotliCompressSync(bytes, {
          params: {
            [zlib.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
            [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length,
          },
        })
      : gzipSync(bytes, { level: 6 })
  );
  if (compressedBytes < MAX_CACHE_BYTES) {
    compressed.set(key, result);
    result.then(
      (out) => {
        compressedBytes += out.length;
      },
      () => compressed.delete(key)
    );
  }
  return result;
}

async function findStatic(pathname) {
  const candidates = staticCandidates(CLIENT_DIR, pathname);
  if (!candidates) return null;
  for (const path of candidates) {
    try {
      const info = await stat(path);
      if (info.isFile()) return { path, size: info.size };
    } catch {
      // not there; try the next candidate
    }
  }
  return null;
}

async function serveStatic(req, res, pathname, { path, size }) {
  const type = contentTypeFor(path);
  const headers = {
    ...corsHeadersFor(req.url),
    "Cache-Control": staticCacheControl(pathname, type, { preview: PREVIEW }),
    "Content-Type": type,
  };
  const isHead = req.method === "HEAD";

  if (COMPRESSIBLE.test(type) && size >= MIN_COMPRESS_BYTES) {
    headers.Vary = "Accept-Encoding";
    const encoding = pickEncoding(req.headers["accept-encoding"]);
    if (encoding) {
      const body = await compressStatic(encoding, path);
      headers["Content-Encoding"] = encoding;
      headers["Content-Length"] = String(body.length);
      res.writeHead(200, headers);
      res.end(isHead ? undefined : body);
      return;
    }
  }

  headers["Content-Length"] = String(size);
  res.writeHead(200, headers);
  if (isHead) {
    res.end();
    return;
  }
  const stream = createReadStream(path);
  stream.on("error", (err) => res.destroy(err));
  stream.pipe(res);
}

// --- requests --------------------------------------------------------------

function sendPlain(res, status, text, extra = {}, target = "/") {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    ...corsHeadersFor(target),
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...extra,
  });
  res.end(`${text}\n`);
}

async function onRequest(req, res) {
  scheduler?.onRequest();
  const pathname = requestPathname(req.url);
  if (pathname === null) {
    sendPlain(res, 400, "Bad Request", {}, req.url);
    return;
  }

  if (pathname === "/healthz") {
    sendPlain(res, 200, "ok");
    return;
  }

  // Public form endpoints (src/pages/api/*) take POST, and the graduation endpoint also its
  // CORS preflight (OPTIONS); everything else stays read-only.
  const toHandler = isRoutedToHandler(req.method, pathname);
  if (req.method !== "GET" && req.method !== "HEAD" && !toHandler) {
    sendPlain(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" }, req.url);
    return;
  }

  const found = toHandler ? null : await findStatic(pathname);
  if (found) {
    await serveStatic(req, res, pathname, found);
    return;
  }

  wrapDynamicResponse(req, res, {
    encoding: pickEncoding(req.headers["accept-encoding"]),
    preview: PREVIEW,
    onServerError: (status) => console.error(`[server] ${req.method} ${req.url} -> ${status}`),
  });
  // No `next`: unmatched routes render Astro's 404 page.
  await handler(req, res);
}

const server = http.createServer((req, res) => {
  onRequest(req, res).catch((err) => {
    console.error(`[server] ${req.method} ${req.url} failed:`, err);
    try {
      sendPlain(res, 500, "Internal Server Error", {}, req.url);
    } catch {
      res.destroy();
    }
  });
});

server.on("clientError", (_err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  else socket.destroy();
});

server.listen(PORT, HOST, () => {
  console.log(`Started server: http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${PORT}`);
  startScheduler();
});

// The intake scheduler (src/lib/intake/scheduler.ts): with INTAKE_RUNNER=server it evaluates
// queued rows every INTAKE_SCHEDULER_SECONDS; otherwise it does nothing. A failure to load it
// is logged and never stops the site.
// Every request also gives it a chance to tick (scheduler?.onRequest()): Datum parks an idle
// unikernel and its timers stall while parked, so requests are what keeps it on schedule.
let scheduler = null;
async function startScheduler() {
  try {
    const mod = await import(pathToFileURL(SCHEDULER).href);
    scheduler = mod.startIntakeScheduler();
  } catch (err) {
    console.error("[scheduler] could not start:", err instanceof Error ? err.message : err);
  }
}
