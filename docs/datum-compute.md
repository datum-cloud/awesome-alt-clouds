# Deploy alt-cloud.org to Datum Compute (unikernel test)

Status: the production deploy. The site is built as an Astro SSR site and served from a
unikernel workload on Datum Compute (the GitHub Pages deploy was removed). **This
workflow does not manage DNS**: the workload answers on its generated
`*.datumproxy.net` URL, and `www.alt-cloud.org` is pointed at it separately.

| Item     | Value                                                              |
| -------- | ------------------------------------------------------------------ |
| Project  | `datum-cloud`                                                      |
| Workload | `awesome-alt-clouds-uk` (namespace `default`)                      |
| Runtime  | `unikernel`, instance type `datumcloud-d1-standard-2` (the default) |
| Location | `us-central-1` and `us-east-1`, 1 instance each (2 in total)       |
| Image    | `ghcr.io/datum-cloud/awesome-alt-clouds-compute:sha-<sha>-<run>`   |
| Port     | `3000` (HTTP; the edge terminates TLS)                             |
| URL      | generated `https://<name>.datumproxy.net` (printed by the deploy)  |
| Workflow | `.github/workflows/deploy-datum.yml`                               |

Per-branch previews behind Basic Authentication (`preview-datum.yml`,
`preview-cleanup.yml`, `preview-autoclean.yml`) are described in
[datum-compute-previews.md](./datum-compute-previews.md).

## How it fits together

```text
Actions -> Deploy Datum Compute
  pnpm build, bun compute/bundle.js   (-> dist/client, dist/server/bundle.mjs)
  datumctl compute build  Dockerfile.datum  (those + compute/server.js, http.js on bun-slim)
  push ghcr.io/datum-cloud/awesome-alt-clouds-compute:sha-<sha>-<run>
  datumctl compute deploy --runtime-class unikernel --env TURSO_* --env DATA_ENV=production
  check the workload is Available, then smoke-test the URL
```

- The site is built **outside** Docker, so the unikernel image only holds
  `dist/client`, the bundled SSR handler and the server. The build needs Node 26 and
  the dev dependencies, which do not belong in a unikernel root filesystem. Data
  comes from Turso at request time, so the build needs no database. `.dockerignore` keeps everything else out of the build
  context.
- Datum does not replace an instance when the image tag is unchanged, so every run
  uses a new tag (`sha-<short sha>-<run number>`).
- A workload keeps its runtime class. To try general-purpose instead, deploy under
  a new name.

### Triggers

Production deploys **only from a release**. The workflow fires on:

- a pushed `v*` tag, which is what publishing a GitHub release with a new `v*` tag
  does (`gh release create v2.1.0 --target main --generate-notes`),
- `workflow_dispatch` by hand from a `v*` tag (inputs: `project`, `location`), to
  redeploy or roll back. A dispatch from any other ref, `main` included, is skipped.

A merge to `main` does not deploy, and neither do pull requests (previews are a
separate workflow).

- Runs are serialised by the `datum-compute` concurrency group with
  `cancel-in-progress: false`. A run that is waiting is replaced by a newer one, so
  two releases in a row end with a deploy of the latest one.
- Each run builds the site again (about 2.5 minutes end to end).
- The workflow does not manage DNS. The workload has no access control of its own; to
  lock it, set basic auth on the load balancer (`datumctl alb auth set`).

## The server (`compute/server.js`)

A small Bun server, because the unikernel root filesystem has no shell and no Node.
The site is SSR (`output: "server"`, `@astrojs/node` in middleware mode): pages
that list clouds read Turso at request time. `bun compute/bundle.js` folds the
Astro handler and the npm packages it imports (including `@libsql/client/web`)
into `dist/server/bundle.mjs`, so the image holds `dist/client`, that one file,
`server.js` and `http.js` (about 2 MB) and no `node_modules`.

- Listens on `::` port `3000`. Datum networks are IPv6 only, and an IPv4-only socket
  starts but never answers. `/healthz` answers `ok`.
- **Static first.** GET/HEAD try `dist/client` (assets and prerendered pages: blog,
  definitions, extension, submit, 404, rss.xml, robots.txt; `/foo` and `/foo/` map
  to `foo/index.html`, path traversal is rejected). Everything else goes to the
  Astro handler through `node:http`. `POST /api/*` and the CORS preflight
  (`OPTIONS`) for `/api/graduation-requests` also go to Astro (the intake APIs and
  the admin console's `POST /api/awesome/*`); every other method gets `405`.
- **Compression.** Text responses of at least 1 KiB are compressed with brotli
  (quality 5) or gzip, whichever `Accept-Encoding` allows (`q=0` is respected),
  with `Vary: Accept-Encoding`. Static bodies are compressed once and cached in
  memory (capped at 64 MiB). SSR bodies are compressed as a stream while Astro
  renders, so a 1.3 MB `/list/` is never buffered whole.
- **Caching.** `/_astro/*` immutable; static HTML `max-age=300`; other static
  files `max-age=3600`; SSR HTML `public, max-age=300, stale-while-revalidate=3600`
  (404s `max-age=60`) unless the route set its own (clouds.json, llms.txt, ...).
  The data layer also keeps a 60 s in-process cache and serves the last good
  value when Turso is unreachable.
- **Errors.** A 5xx from the handler (e.g. Turso is down and nothing is cached
  yet, right after a cold start) becomes a minimal page (HTML or plain text) with
  `Cache-Control: no-store`; one request's failure never stops the process.
- **CORS.** Responses carry `Access-Control-Allow-Origin: *`, as GitHub Pages did, so
  `clouds.json` and `llms.txt` can be fetched from other origins. Admin paths
  (`/awesome`, `/api/awesome`) never get it, and `/api/graduation-requests` answers
  with the exact allowed extension origin instead (`EXTENSION_ORIGINS`).
- **No access control.** The server does not check credentials. Basic auth is a load
  balancer setting (`datumctl alb auth set`), checked by Envoy at the edge.
- **Runtime env** (set by `deploy-datum.yml` with `--env`): `TURSO_DATABASE_URL`
  (secret), `TURSO_AUTH_TOKEN` (from the **read-write** secret `TURSO_AUTH_TOKEN_RW`:
  the server now writes submissions, admin actions and rate limits),
  `DATA_ENV=production`, `TURSO_ORG` (repository variable), plus the intake settings
  (`ALTCHA_HMAC_KEY`, `IP_HASH_SALT`, `ADMIN_OIDC_*`, `ADMIN_EMAIL_DOMAINS`,
  `SESSION_SECRET`, `GITHUB_DISPATCH_TOKEN`, `EXTENSION_ORIGINS`). The full list and
  how to create each one is in
  [the cutover runbook](./superpowers/plans/2026-11-25-db-native-intake-cutover-runbook.md).

Run it locally after `pnpm build && bun compute/bundle.js`:
`TURSO_DATABASE_URL=file:./local.db PORT=4777 bun compute/server.js`.

## One-time setup

1. **Service account** with edit access to the `datum-cloud` project; save its
   credentials JSON as the repository secret `DATUM_SA_CREDENTIALS` (Settings ->
   Secrets and variables -> Actions). No GitHub environment is used.
2. **GHCR package** `awesome-alt-clouds-compute` must be **public** (the workload
   pulls anonymously) and this repository needs the **Write** role under "Manage
   Actions access". GHCR creates new packages as private and visibility cannot be
   changed through the API. Set both in
   https://github.com/orgs/datum-cloud/packages/container/awesome-alt-clouds-compute/settings.
3. **Turso**: repository secrets `TURSO_DATABASE_URL` (`libsql://alt-cloud-<org>.turso.io`)
   and `TURSO_AUTH_TOKEN_RW` (`turso db tokens create alt-cloud`, read-write), and the
   repository variable `TURSO_ORG`, plus the intake secrets/variables from the cutover
   runbook. The workflow checks all of them before building.
4. Optional: the `DATUM_PROJECT` repository variable.

Check that Compute is enabled: `datumctl compute access --project datum-cloud`.

## Smoke test

After the rollout the workflow requires, in this order:

1. `GET /` returns `200` at least 3 times within 20 attempts, 15 s apart. The edge
   can answer `503` for a few minutes after an instance is replaced.
2. `/llms.txt`, `/clouds.json`, `/watchlist.json`, `/robots.txt`, `/list/` and a
   category page return `200`.
3. `GET /` with `Accept-Encoding: br, gzip` returns a `Content-Encoding`.
4. `GET /clouds.json` returns `Access-Control-Allow-Origin: *`.

## Build and test the image locally

The compute plugin must be new enough for `--buildkit-host`
(`datumctl plugin install compute@v0.12.10`). The default Docker driver cannot
export an OCI image, so use a `docker-container` BuildKit:

```bash
pnpm install --frozen-lockfile && pnpm build && bun compute/bundle.js

docker buildx create --name dc --driver docker-container --bootstrap
datumctl compute build --analyze \
  --buildkit-host docker-container://buildx_buildkit_dc0 \
  --output ./uk-image.tar .          # or --push --output ghcr.io/...:<tag>
```

To try the server without Docker, run it from the repo:
`TURSO_DATABASE_URL=file:./local.db PORT=3000 bun compute/server.js` (build
`local.db` with `scripts/db_migrate.py` and `scripts/import_to_turso.py`), or
point `TURSO_DATABASE_URL` at `turso dev` (`http://127.0.0.1:8080`) to exercise
the HTTP client the image uses.

## Check the workload

```bash
datumctl get workload awesome-alt-clouds-uk -n default --project datum-cloud
datumctl get httpproxy awesome-alt-clouds-uk -n default --project datum-cloud
datumctl get networkservice awesome-alt-clouds-uk -n default --project datum-cloud
datumctl compute logs awesome-alt-clouds-uk --project datum-cloud
```

## Test log

**Run 1** (`sha-cf1a38b-1`, unikernel, no auth, no compression): every step passed,
including the smoke test. Control plane was healthy: workload `Available`
(`AvailablePlacementFound`), HTTPProxy `Accepted`/`Programmed`, certificates ready
(shared wildcard), network service `Ready` with 1 interface in 1 location. The
instance log showed `Started server: http://:::3000`.

**Reliability.** Sampling the URL by hand gave mixed results:

| When (after the rollout) | Result                                                      |
| ------------------------ | ----------------------------------------------------------- |
| first minutes            | 12 requests to `/`: 2 x `200`, 10 x `503`                  |
| ~5-10 minutes            | mostly timeouts at 8 s (`/` took 2-4 s when it did answer)  |
| later                    | 6/6 `200` on `/`; 25/25 `200` on `/robots.txt`, interleaved with 25/25 on a general-purpose control workload |

So the early `503`s did clear, and the later failures overlap with the slow,
uncompressed 1.49 MB home page and a short client timeout, which makes them
inconclusive. Other Datum sites (agents.datum.net, datum.net) reported the unikernel
runtime unstable behind `*.datumproxy.net`; this run neither confirms nor rules that
out. It needs a longer observation.

Latency baseline: time to first byte is about 0.9 s even for a 77-byte file, on both
the unikernel and the general-purpose control, so that part is the edge, not the app.

## Open questions and next steps

- Sample the URL for longer (for example 100+ requests over 30 minutes) to decide
  whether the early `503`s are only a post-rollout warm-up.
- Compare against a general-purpose workload under a new name (for example
  `awesome-alt-clouds-gp`) built from the regular `Dockerfile`.
- The workflow only runs from `main` now: it must be merged before the push trigger
  fires, and a manual run needs the file on the default branch too.
- Only after the deployment is judged stable: DNS (not part of this work).

## Cleanup

```bash
datumctl compute destroy awesome-alt-clouds-uk --project datum-cloud --yes
```

This removes the instances and the generated URL and frees the HTTPProxy quota.
