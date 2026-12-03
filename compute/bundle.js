// Bundles the Astro server build (dist/server/entry.mjs + chunks + the npm
// packages it imports) into one file, dist/server/bundle.mjs (plus the
// import-free env/database guard, src/lib/db-guard.ts, into
// dist/server/db-guard.mjs for compute/server.js), so the unikernel
// image needs no node_modules (`npm ci --omit=dev` is ~200 MB, and the root
// filesystem is held in memory).
//
// Run after `npm run build`, under Bun (the same runtime that serves it):
//   bun compute/bundle.js
//
// Kept external (never loaded in the image):
// - `@libsql/client` (exact specifier): the native SQLite client, only used for
//   `file:` URLs in dev/tests. DATA_ENV=production|preview refuses those URLs.
//   `@libsql/client/web` (the HTTP client production uses) IS bundled.
// - `libsql`: the native binding behind it.
// - `sharp`: Astro's image service; the site does not transform images at runtime.
//
// The output must stay inside a `server/` folder: @astrojs/node finds the client
// directory by walking up from import.meta.url to the build's server folder.

import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const serverDir = join(root, "dist", "server");
const EXTERNAL = new Set(["@libsql/client", "libsql", "sharp"]);

const externalNative = {
  name: "external-native",
  setup(build) {
    build.onResolve({ filter: /^(@libsql\/client|libsql|sharp)$/ }, (args) =>
      EXTERNAL.has(args.path) ? { path: args.path, external: true } : undefined
    );
  },
};

const result = await Bun.build({
  entrypoints: [join(serverDir, "entry.mjs")],
  target: "bun",
  format: "esm",
  outdir: serverDir,
  naming: "bundle.mjs",
  plugins: [externalNative],
});

// The env/database guard, loaded by compute/server.js before it listens.
const guard = await Bun.build({
  entrypoints: [join(root, "src", "lib", "db-guard.ts")],
  target: "bun",
  format: "esm",
  outdir: serverDir,
  naming: "db-guard.mjs",
});

// The intake scheduler (INTAKE_RUNNER=server), started by compute/server.js after it listens.
const scheduler = await Bun.build({
  entrypoints: [join(root, "src", "lib", "intake", "scheduler.ts")],
  target: "bun",
  format: "esm",
  outdir: serverDir,
  naming: "intake-scheduler.mjs",
  plugins: [externalNative],
});

for (const build of [result, guard, scheduler]) {
  if (!build.success) {
    for (const log of build.logs) console.error(log);
    process.exit(1);
  }
  for (const output of build.outputs) {
    console.log(`bundled ${output.path} (${(output.size / 1024).toFixed(0)} KiB)`);
  }
}
