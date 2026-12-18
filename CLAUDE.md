# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`awesome-alt-clouds` is a curated "awesome list" of 400+ alternative cloud providers, served by an Astro SSR site at [alt-cloud.org](https://www.alt-cloud.org) (Datum Compute, unikernel). Its distinguishing feature: submissions are evaluated by an automated GitHub Actions + Python + Claude API pipeline and approved by a maintainer in an admin console, with no GitHub issues or PRs involved.

**The Turso (libSQL) database is the single source of truth.** The site, `/clouds.json`, `/watchlist.json` and `/llms*.txt` are served live from it (60 s in-process cache). `README.md` and `WATCHLIST.md` are **rendered mirrors**: `sync-readme.yml` regenerates them from the production database (`scripts/render_readme.py`, `scripts/render_watchlist.py`) and the bot commits them to `main`. Hand edits to README entry bullets or WATCHLIST rows are overwritten by the next sync; only the prose around them (intro, Contributing, WATCHLIST "How it works") is hand-maintained and preserved. Never hand-edit data files; change the database (admin console, or the scripts below).

The pipeline is described in "Intake pipeline" below. The design spec is `docs/superpowers/specs/2026-11-25-db-native-intake-design.md`; the live cutover steps are in `docs/superpowers/plans/2026-11-25-db-native-intake-cutover-runbook.md`. `analysis/*.md` are historical.

## Commands

Data lives in Turso; locally it is a SQLite file (see `CONTRIBUTING.md` section 2 for the full walkthrough).

```bash
cp .env.example .env && export $(grep -v '^#' .env | xargs)   # file:./local.db, DATA_ENV=local
python3 scripts/db_migrate.py
python3 scripts/import_to_turso.py --skip-submissions         # --dry-run to test in memory

pnpm install
pnpm dev            # Astro dev server, http://localhost:4321
pnpm build          # astro build -> dist/ (SSR, @astrojs/node)
bun compute/bundle.js  # dist/server/bundle.mjs (what the Datum image runs)
bun compute/server.js  # production server, PORT env
pnpm test               # vitest
pnpm check           # astro check
pnpm lint            # eslint . && astro check
pnpm lint:fix
pnpm format           # prettier --write .
pnpm format:check
```

Python (pipeline scripts + tests; `ci.yaml` runs pytest and `pnpm test`):

```bash
python3 -m pip install --user --break-system-packages -r requirements-dev.txt pyyaml
pytest tests/
ruff check scripts/ tests/
ruff format scripts/ tests/
```

Single test: `pytest tests/test_evaluate_submission.py::TestClassName::test_name`

Regenerate the mirrored files from the DB (what `sync-readme.yml` does):

```bash
python3 scripts/render_readme.py
python3 scripts/render_watchlist.py
```

## Architecture

### Astro frontend (`src/`)

- Design: Figma "Alt-Cloud.org" (file `7wVgJEWswk7GS4lrWXp2gz`). Tokens live in `src/styles/global.css` (`midnight`/`mint`/`muted`/`paper`, JetBrains Mono ExtraBold headings, Alliance No.1 body self-hosted from `public/fonts/`). The legacy token names (`cream`, `rich-earth`, `bright-tangerine`, …) are remapped onto the new palette for re-chromed pages (Compare/Watchlist/Submit) and script-rendered compare markup; don't use them in new code.
- Styling convention (Tailwind v4): style markup with **utilities** (layout, spacing, type, colour, states such as `hover:`/`aria-pressed:`/`group-hover:`, and `short:` for viewports ≤900px tall). Repeated primitives used across pages (`.btn*`, `.tag`, `.select-field`, `.arrow-link`, `.rail-block`, `.prose-content`, header/footer/shell) are classes in `@layer components` of `global.css`, so a utility on the same element always wins. Use a scoped `<style>` only for what utilities can't express cleanly: table/child-selector rules and the phone reflow in `list/CloudTable.astro`, the `::after` art in `site/DatumPromo.astro`. Don't style the same property of an element from both a scoped `<style>` and a utility: scoped CSS is unlayered and silently beats utilities. Scoped styles also don't reach markup rendered by a child component (e.g. the SVG from `InlineSvg`); pass utilities through its `class` prop instead.
- Shared chrome: `Base.astro` renders `components/site/SiteHeader` + `NewsletterBand` + `SiteFooter` (opt out with `chrome={false}`; highlight a nav item with `nav="list|definitions|contribute|blog"`). Two-column pages use `components/site/SidebarShell.astro` (270px rail + main). Nav/outbound URLs live in `src/lib/site-links.ts`.
- `src/pages/index.astro` — landing page (hero, stats, categories, criteria, newest, open-by-design). The hero halftone is a WebGL2 port of Figma's Halftone shader in `components/home/HeroClouds.astro` over a static poster (`public/hero-poster.png`). Legacy `/?search=…`, `/#<category>` and `/#about` links are redirected client-side to `/list/` / `/definitions/`.
- `src/pages/list/index.astro` — the filterable directory (List table + Grid tiles, `?category=&tags=&search=&sort=&view=`); client logic in `src/scripts/list-filters.ts`; view model in `src/lib/list-items.ts`. Items link to `/<slug>/` only when a publishable profile exists, otherwise to the provider site.
- `[slug].astro` — per-cloud detail page (`CloudDetail` layout + `DetailSidebar` rail; optional `updates:` frontmatter renders "Provider updates"); `categories/[slug].astro` — 5 static category pages (retired slugs redirect via `src/lib/legacy-redirects.ts`); `definitions/` — criteria/categories/tags (generated from the taxonomy); `extension/`; `compare.astro` — side-by-side comparison (localStorage basket, max 3); `blog/` (optional `icon:` frontmatter picks a pixel icon from `src/lib/pixel-icons.ts`); the intake pages are listed under "Intake pipeline".
- Per-provider detail profiles live in the database (`profiles` table, read by `src/lib/data/profiles.ts`); `src/content/clouds/<slug>.mdx` is only the historical import source for `scripts/import_to_turso.py`. A profile's `status` is `"draft"` (default, set by the approve job) or `"reviewed"`; maintainers flip it on `/admin/profiles` or with `scripts/profile_admin.py set-status`. Flipping to draft invalidates the in-process cache only; pages are served `public, max-age=300, stale-while-revalidate=3600`, so a shared cache can keep an unpublished page for up to ~65 min.
- `src/content/blog/<slug>.md` — editorial posts, frontmatter includes `draft: boolean` (default `false`).
- `src/lib/profile.ts` / `src/lib/blog.ts` — the **publish gate**: `getPublishableProfiles()` / `getPublishablePosts()` filter drafts out unless the build is in preview mode. This same filter drives both route generation (`getStaticPaths()`) and homepage/search link visibility, so a route and its links never drift apart. Don't build a new draft-aware feature without going through this gate.
- `src/lib/clouds.ts` — canonical `slugify()`. Mirrored byte-for-byte in `scripts/lib/slugify.py`; MDX filenames in `src/content/clouds/` must match the slug this produces. Keep both in sync if you touch either.
- `src/lib/taxonomy.ts` — the 5-cloud taxonomy (Infrastructure / Workload / Sovereign / Service / Vertical), the tag vocabulary and tag labels. **Mirrors `scripts/lib/taxonomy.py` (the Python source of truth)**; `tests/test_taxonomy_sync.py` fails if they drift. `scripts/evaluate_submission.py:CATEGORIES` and `scripts/generate_llms.py` read from the Python module, and `src/lib/categories.ts` reads from the TS one, so there is one taxonomy in two languages — don't hard-code category lists anywhere else.
- Tags: _workload tags_ (5 families: App, Data, AI, Agent, Build & Run) are only valid on Workload entries; _cross-cutting_ tags (`agent-native`, `open-source`, `owns-hardware`, `gpu`), `region:<code>` and the derived `unverified` pseudo-tag apply to every category. `normalize_classification()` in `scripts/lib/classification.py` enforces this for LLM output (fail-open: invalid tags are dropped with a warning).
- The List page (`/list/`) filters by category **and** tag; counts are faceted (each count = entries matching all _other_ active filters), computed client-side in `src/scripts/list-filters.ts` (`refreshFacets`), shown as option counts in the Category and Tags selects.

### Preview vs. production build

`site.config.mjs` is the single deploy-profile switch (`preview: true | false`, `blockSearchBots`). It controls, via `astro.config.mjs`'s `__SITE_PREVIEW__` define and `src/lib/site.ts`'s `sitePreview` export:

- base path (`/awesome-alt-clouds/` on preview vs. site root in production)
- whether `status: draft` MDX / `draft: true` posts get built at all
- robots.txt / meta-robots crawler blocking

Always read `sitePreview` from `src/lib/site.ts`, never re-import `site.config.mjs` directly at runtime — Vite inlines the value at config-load time and a live re-import risks a stale value.

### Intake pipeline (DB-native; no GitHub issues)

```
Anyone: /submit (public; linked from the browser extension)  ->  POST /api/submissions (public, rate-limited + ALTCHA)
   ALTCHA (self-hosted proof of work) + honeypot + rate limit (5 batches/client/h, <=10 URLs; IPv6 clients are keyed by /64) + public-URL check + quick duplicate check
   INSERT submission_batches + submissions(status=queued)  ->  repository_dispatch `evaluate-submission` {batch_id}
   201 {token}  ->  /submit/status/<token>   (private status page, noindex, no-store)

Actions (evaluate-submission.yml -> scripts/evaluate_submission.py, 3-stage fetch cascade, Claude)
   queued -> evaluating -> evaluated | duplicate | failed;  stores score, criteria, report_md, suggested{name,description,category,tags}

Maintainer: /admin  (JumpCloud OIDC, Datum staff only)  ->  /admin/submissions/<id>
   Approve (edit fields / score override) -> evaluated -> approving + dispatch `approve-submission` {id}
   Reject (reason shown on the status page), Add to watchlist, Re-evaluate: direct DB writes in TS, each with an audit_log row

Actions (approve-submission.yml -> scripts/approve_submission.py)
   approving -> approved + cloud + tags + DRAFT profile in ONE atomic batch  ->  dispatch `data-changed`
Actions (sync-readme.yml, on `data-changed` + nightly; 1d read-only token minted per run)  ->  render_readme.py / render_watchlist.py -> bot commit to main
```

- **State machine**: `queued -> evaluating -> evaluated|duplicate|failed`, `evaluated -> approving|rejected|watchlisted|queued`, `approving -> approved|evaluated`, `failed -> queued`; `approved/rejected/duplicate/watchlisted` are terminal. One table, mirrored in `src/lib/intake/status.ts` and `scripts/lib/intake_status.py` (sync test `tests/test_intake_status_sync.py`). Every change is a compare-and-set (`UPDATE ... WHERE status = <src>`) plus an `audit_log` row, in one batch.
- **Dispatch is best-effort** (`src/lib/intake/dispatch.ts`, 5 s timeout, never throws). If it fails the row stays `queued`/`approving` and `sweep.yml` (manual only while production runs `INTAKE_RUNNER=server`; restore its cron if production goes back to `actions`, production only) re-dispatches rows older than 10 min; `evaluating` rows older than 30 min go back to `queued` first. Previews have no cron: the admin console has a **Re-dispatch** button (`/api/admin/redispatch`, `src/lib/admin/redispatch.ts`) with the same rules.
- **One runner (`INTAKE_RUNNER=actions|server`)**: exactly one runner evaluates and approves. `actions` (default) is the flow above. `server` runs it in the admin request: an **Evaluate** button (queued rows, or `evaluating` rows older than 10 min; "Evaluate all queued" does up to 3 in parallel) and Approve/Graduate write the cloud, tags and draft profile in one guarded batch (`src/lib/admin/evaluate.ts`, `src/lib/intake/evaluate/`, `src/lib/intake/approve/`). Queued rows are also evaluated **automatically** by an in-process scheduler (`src/lib/intake/scheduler.ts`, bundled as `dist/server/intake-scheduler.mjs` and started by `compute/server.js` after it listens): every `INTAKE_SCHEDULER_SECONDS` (default 120, `0` = off) it evaluates up to 3 due rows per table (queued, or `evaluating` older than 10 min) as actor `scheduler`, never two ticks at once, and logs one `[scheduler] tick` line per run (a heartbeat). Approve stays manual. Datum parks an idle unikernel in a snapshot and its timers' monotonic clock stalls while parked, so `compute/server.js` also calls `onRequest()` on every request, which ticks when the last tick is older than the period by the wall clock: in practice the queue advances when the site gets traffic (any page view, a submission, an admin visit). An evaluation cut off by a park is picked up again once stale. A truly hands-off schedule would need an outside trigger (cron calling an endpoint) or the `general-purpose` runtime class, which does not suspend. Each evaluation must finish within `INTAKE_EVALUATE_DEADLINE_SECONDS` (default 50, below the proxy timeout; past it the row ends `failed`, the abandoned attempt's requests are cancelled and it can no longer write a result), and `INTAKE_DAILY_EVALUATION_CAP` (default 200, counted from `audit_log` since 00:00 UTC) bounds spend. An `approving` row older than 5 min (an approve request that was cut off) gets a **Return to evaluated** button. Re-evaluate checks the cap before it requeues. The server publishes the mode to the `settings` table; the Python jobs and the sweep exit without work when it says `server`, and Re-dispatch is refused. The TS evaluator is a port of the Python one with golden fixtures under `tests/fixtures/eval/` (`scripts/record_eval_fixtures.py` re-records them; `scripts/parity_shadow.py` compares both on live URLs against a local DB copy).
- **Python vs TS**: LLM/fetch work and README-affecting validation stay in Python in Actions (`evaluate_submission.py`, `approve_submission.py`, `evaluate_graduation.py`, `approve_graduation.py`); plain status writes (reject, watchlist, evidence triage, profile status) happen in TS on the server (`src/lib/admin/`).
- **Unpublish / Publish**: an approved submission's cloud can be hidden (`clouds.hidden = 1`, migration 0005) from the submissions list or detail page (`src/lib/admin/visibility.ts`, audit `cloud.unpublish`/`cloud.publish`, dispatches `data-changed`). A hidden cloud keeps its row, tags and profile but is left out of every public view (`loadClouds`/`list_clouds` filter it, so the site, `/clouds.json`, `/llms*.txt` and README.md drop it) and cannot be graduated; the duplicate checks pass `includeHidden`/`include_hidden=True` so it is still recognised.
- Inclusion needs >=2 of 3 criteria (transparent pricing, self-service signup, public SLA/status page): 🟢 = 3/3, 🟡 = 2/3. A 1/3 result can go to the watchlist.
- Fetch cascade lives in `scripts/lib/fetcher.py` (Jina Reader -> requests -> Claude web_search) and is SSRF-guarded (`assert_public_url`, redirects re-checked): never call `requests.get()` directly on a candidate site, use `fetch_page_with_fallback()`/`safe_get()`.
- **README-safe text**: names/descriptions written into README bullets must not contain `[ ] < >` or control chars (`scripts/lib/readme_text.py` mirrors `src/lib/readme-text.ts`; shared fixture `tests/fixtures/intake/readme_text.json`). Legacy README data is not re-validated.
- Python scripts are CLI automation invoked by Actions: they read inputs from `os.environ`/argv (`ANTHROPIC_API_KEY`, `TURSO_*`, `DATA_ENV`, the dispatch payload), and **fail open** where a legitimate submission must not be blocked (record `failed` + `last_error`, never crash the job). The sweep always exits 0.
- **DB target (`resolve_target` / `resolve-db`)**: every dispatched job resolves its database only through `.github/actions/resolve-db` -> `scripts/lib/db_target.py::resolve_target(payload)`. `target: "preview"` can never yield the production URL; `target: "production"` ignores any `db` field. Production uses `TURSO_AUTH_TOKEN_RW`; a preview mints a 1 h token with the Turso CLI. **A preview never touches production** (also enforced by `src/lib/db-guard.ts` and `dispatchTarget()`), and previews never dispatch `data-changed`.
- `repository_dispatch` always runs the **default-branch** workflow code, so dispatched jobs run `main`'s workflows even for a preview: merge workflow changes to `main` before testing the full flow on a preview.
- Auto-generated profiles always land as `status: draft` and an existing profile is never overwritten by a re-run (approve job, `backfill_profiles.py`), so a maintainer's `reviewed` flip can't be reverted by the bot.
- Workflows that must trigger downstream workflows or push to `main` use a GitHub App token (`APP_ID`/`APP_PRIVATE_KEY`), not `secrets.GITHUB_TOKEN`: `approve-*.yml`, `sweep.yml`, `sync-readme.yml`, `graduation-request.yml`. The App needs `Contents: write` (dispatch + README commit).

#### Public routes and APIs

`/submit` and `/submit/status/<token>` (public; the status page is token-gated, noindex; the old `/awesome/submit[/status/<token>]` URLs 301 here), `/graduate/<slug>` + `/graduate/status/<token>`, `/watchlist` (evidence form), `GET /api/altcha` (a signed ALTCHA challenge for the forms' widget), `POST /api/graduation-requests` (+ CORS preflight for the browser extension), `POST /api/watchlist/<id>/evidence`. All answer through `compute/server.js`, which routes `POST /api/*` (and only the graduation `OPTIONS`) to Astro; everything else non-GET/HEAD is 405.

#### Admin console (`/admin`, `src/lib/admin/`)

Pages: `/admin` (queue), `/admin/submissions[/<id>]`, `/admin/graduations[/<id>]`, `/admin/watchlist` (evidence triage + promote), `/admin/profiles` (draft/reviewed/no-profile tabs, toggle) + `/admin/profiles/<slug>[/edit]` (preview, edit), `/admin/audit`; `/admin/login` + `/admin/callback` (JumpCloud OIDC, scopes `openid email profile`) and `/admin/signed-out` (open; where logout lands). Mutations are `POST /api/admin/{submissions/<id>,graduations/<id>,watchlist/<id>,profiles/<slug>,profiles/<slug>/edit,profiles/<slug>/delete,profiles/<slug>/regenerate,redispatch,logout}`.

- **Search and paging**: `/admin/submissions/` (`?q=` matches name, URL or `#id`) and `/admin/profiles/` (`?q=` matches name or slug) search server-side with escaped `LIKE` (`src/lib/admin/search.ts`), combined with the status filter, and page with a numbered pager (`components/admin/AdminPager.astro`). `/admin/profiles/` has a **no profile** tab (`?status=missing`) listing clouds without one.
- **Edit cloud & profile** (`/admin/profiles/<slug>/edit`, linked from the Submissions list/detail and the Profiles list/preview; `src/lib/admin/cloud-edit.ts`, `POST /api/admin/profiles/<slug>/edit`): one form for the cloud's name, description, category and tags plus every profile field and the body (not the provider updates, slug, URL, score or 🔵). Strict validation (README-safe text, taxonomy tags with the workload-only-on-Workload rule), one batch with compare-and-set on `clouds.updated_at` and `profiles.updated_at`, a `cloud.edit` audit row holding previous and new values, profile status untouched; README fields dispatch `data-changed`. A rename keeps the slug. A cloud without a profile gets a draft one when a profile field is filled in.
- **Delete cloud** (danger zone on `/admin/profiles/<slug>/edit`, `src/lib/admin/delete-cloud.ts`, `POST /api/admin/profiles/<slug>/delete` with `{confirm: <slug>, cloudUpdatedAt}`): removes the cloud permanently, unlike Unpublish: its row, tags, profile, provider updates and closed graduation requests (children deleted explicitly; the libSQL client does not enforce `ON DELETE`), and clears `submissions.cloud_id` (the submission keeps its history). Refused (409) while a graduation request is open or the cloud changed. One batch, CAS-first `cloud.delete` audit row holding the whole cloud; dispatches `data-changed`. The duplicate checks then no longer see it, so the provider can be submitted again.
- **Every cloud can have a profile**, whatever its score: **Generate profile** (no-profile tab and edit page) uses the Recreate endpoint, which inserts a first draft when none exists; `backfill-profiles.yml` defaults to `score_filter=all`.
- **Recreate profile** (button on `/admin/profiles/<slug>`, `src/lib/admin/regenerate-profile.ts`): runs the approve job's generator (`buildProfile`) again and replaces every profile field, the body and the provider updates, back to `draft`. One batch, compare-and-set on `updated_at`; the `profile.regenerate` audit row keeps the previous profile. Needs `ANTHROPIC_API_KEY` (503 without) and runs within `INTAKE_PROFILE_TIMEOUT_SECONDS`.

- Auth: JumpCloud OpenID Connect (authorization code + PKCE, `src/lib/admin/oidc.ts` on `oauth4webapi`). JumpCloud only lets in the user groups bound to the app; the callback then requires an email in `ADMIN_EMAIL_DOMAINS` (default `datum.net`), `email_verified` not false, and, when `ADMIN_OIDC_ALLOWED_GROUPS` is set, one of those groups (`authorizeClaims`). The guard re-checks the email domain on every request. Session: HMAC-signed cookie `{sub, email, exp}` (`SESSION_SECRET`, `HttpOnly; Secure; SameSite=Lax`, **24 hours**); the audit actor is the email. Logout is **stateless and local** (JumpCloud keeps its own SSO session; a copied cookie stays valid until expiry). It lands on `/admin/signed-out`, not `/admin/login`, which would go straight back through JumpCloud's open SSO session. On a preview, logout sets an `admin_signed_out` marker cookie that makes the guard ignore the browser's cached Basic credentials until `/admin/login` clears it (it can only deny, never grant). Suspending someone in JumpCloud blocks new logins at once but an existing cookie lives up to 24 h: rotate `SESSION_SECRET` and redeploy to revoke everyone now. `ADMIN_AUTH_MODE=preview` (only with `DATA_ENV=preview`) takes the actor `preview:<user>` from the Basic Auth header and checks the password itself against `ADMIN_PREVIEW_CREDENTIALS_SHA256` (SHA-256 of `user:password`; unset = 503, wrong = 401 with `WWW-Authenticate`), so the console stays closed even if the Basic Auth in front of the preview is removed. New submissions are an admin route too (`POST /api/admin/submissions`): only a signed-in maintainer can queue URLs, which keeps the daily evaluation cap for real submissions. Login tests run against a fake IdP (`src/lib/admin/fake-idp.ts`).
- Every `POST /api/admin/*` checks `Origin` against the site origin (server config, never the Host header; `ADMIN_SITE_ORIGIN` overrides it on previews only).
- Every `/admin/*`, `/api/admin/*`, `/graduate/status/*` response is `Cache-Control: private, no-store` and noindex (`src/middleware.ts` -> `handleAdminRequest` in `src/lib/admin/guard.ts`).

#### Invariants (do not break)

- Every `/admin/*` and `/api/admin/*` page/route exports `prerender = false` (`src/lib/admin/prerender.test.ts` enforces it): `compute/server.js` serves prerendered files before the middleware, so a prerendered admin page would skip auth. All admin **POSTs live under `/api/admin`** (the server and middleware rules are keyed on that prefix).
- No `*.test.*`/`*.spec.*` files under `src/pages/` (they become routes; `src/lib/pages-no-tests.test.ts` guards it). API route tests live in `src/lib/intake/` and `src/lib/admin/`.
- Multi-statement writes are **atomic batches, strict-CAS first**: put the status transition first (`transition_stmts(..., strict=True)` in Python), dependent writes after it, so a lost compare-and-set aborts and rolls back the whole batch. The approve jobs insert the cloud in the same batch as `approving -> approved`.
- Python/TS shared rules have shared fixtures under `tests/fixtures/intake/` asserted from both languages (URL safety, README-safe text, domains). Change both sides together.
- Raw IPs are never stored: only `sha256(ip + IP_HASH_SALT)`. The client IP is the rightmost `X-Forwarded-For` entry (appended by Envoy).

**Production deploys only from a release**: `deploy-datum.yml` runs when a `v*` tag is pushed (publish a GitHub release, e.g. `gh release create v2.1.0 --target main --generate-notes`) or is dispatched from a `v*` tag to redeploy or roll back. A merge to `main` deploys nothing.

#### Runtime environment (set on the Datum workload by `deploy-datum.yml`/`preview-datum.yml` via `--env`)

| Variable                                                                      | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `TURSO_ORG`, `DATA_ENV`             | Database + guard. Production now runs on the **read-write** token (the server writes intake data); `DATA_ENV=production\|preview\|local` makes the server refuse a database that does not belong to it.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ALTCHA_HMAC_KEY`                                                             | Signs the ALTCHA proof-of-work challenges on every public form (`src/lib/intake/altcha.ts`, self-hosted, no third party; previews generate one per deploy). `openssl rand -hex 32`. Changing it only invalidates challenges open at that moment.                                                                                                                                                                                                                                                                                                                                                                         |
| `IP_HASH_SALT`                                                                | Salt for the stored IP hash (rate limits/abuse only). Required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ADMIN_OIDC_ISSUER`, `ADMIN_OIDC_CLIENT_ID`, `ADMIN_OIDC_CLIENT_SECRET`       | The JumpCloud OIDC app (redirect URI `https://www.alt-cloud.org/admin/callback`). The issuer must be `https://`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SESSION_SECRET`                                                              | HMAC key for the admin session cookie.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ADMIN_EMAIL_DOMAINS`, `ADMIN_OIDC_ALLOWED_GROUPS`, `ADMIN_OIDC_GROUPS_CLAIM` | Email domains allowed into `/admin` (default `datum.net`; empty falls back to it, never to "anyone"); optional JumpCloud groups (empty = any staff) and the claim that carries them (default `groups`).                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GITHUB_DISPATCH_TOKEN`                                                       | Token for `POST /repos/.../dispatches` (fine-grained, `contents: write` on this repo only). Required with `INTAKE_RUNNER=actions`; optional with `server`, where it only sends `data-changed` (without it README.md/WATCHLIST.md wait for the nightly `sync-readme` run). **It is a repository write credential** (it can also push commits/branches) held by internet-facing servers: `main` must be protected so only the GitHub App can push, previews hold their own separate token (`PREVIEW_INTAKE_DISPATCH_TOKEN`) so it can be revoked independently, and rotating it means updating the secret and redeploying. |
| `EXTENSION_ORIGINS`                                                           | Comma list of `chrome-extension://<id>` origins allowed to call the graduation API with CORS and without the ALTCHA check (never a web origin, `*` or `null`).                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ADMIN_AUTH_MODE`                                                             | Unset/`oidc` (default, JumpCloud) or `preview` (previews only). Anything else, including the retired `oauth` (GitHub), refuses to start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ADMIN_SITE_ORIGIN`                                                           | Preview only: the preview's own https origin for the Origin check and OAuth redirect; ignored in production.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `INTAKE_RUNNER`                                                               | `actions` (default) or `server`; anything else refuses to start. Production sets it in `deploy-datum.yml` (`env.INTAKE_RUNNER`, now `server`), previews with the `intake_runner` input (default `server`).                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ANTHROPIC_API_KEY`                                                           | Claude key for in-server evaluation and draft profiles; passed to the workload only when `INTAKE_RUNNER=server` (repository secret of the same name).                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `INTAKE_DAILY_EVALUATION_CAP`, `INTAKE_EVALUATE_DEADLINE_SECONDS`             | Server mode: the scheduler period `INTAKE_SCHEDULER_SECONDS` (default 120, `0` turns automatic evaluation off), evaluations per UTC day (default 200, repository variable), the per-evaluation deadline (default 50 s) and `INTAKE_PROFILE_TIMEOUT_SECONDS` (draft profile budget at approve, default 35 s). Set both time budgets below the measured proxy timeout.                                                                                                                                                                                                                                                     |

GitHub forbids repository secrets/variables starting with `GITHUB_`, so the dispatch token's repo secret is `INTAKE_DISPATCH_TOKEN`. The other repo settings are `ADMIN_OIDC_CLIENT_SECRET`/`SESSION_SECRET`/`IP_HASH_SALT`/`ALTCHA_HMAC_KEY` (secrets) and `ADMIN_OIDC_ISSUER`/`ADMIN_OIDC_CLIENT_ID`/`ADMIN_EMAIL_DOMAINS`/`ADMIN_OIDC_ALLOWED_GROUPS`/`ADMIN_OIDC_GROUPS_CLAIM`/`EXTENSION_ORIGINS` (variables; the issuer and client id may also be secrets of the same name, which `deploy-datum.yml` falls back to); previews use `PREVIEW_IP_HASH_SALT` and `PREVIEW_INTAKE_DISPATCH_TOKEN`. `deploy-datum.yml` fails fast naming any empty one. The full table with creation steps is in the cutover runbook.

### `README.md` entry format

Strict, since `scripts/lib/entry_format.py` parses and writes it (`render_readme.py` renders it from the database; `import_to_turso.py` is the one-shot importer):

```
* 🟢 [Service Name](https://example.com/) - Short description starting with a verb. <!-- tags: llm-inference, gpu -->
* 🟡🔵 [Early Provider](https://example.org/) - Emerging & Unverified entry.
```

Bullet is `*` (not `-`); badge is required (🟢/🟡, plus an optional `🔵` for Emerging & Unverified — parsed by `scripts/lib/entry_format.py`, the shared parser/formatter); separator is exactly `-`; an optional trailing `<!-- tags: a, b -->` comment holds the tags; alphabetical (case-insensitive) within each `## Category` section (the renderer sorts). An entry lives in exactly one of the five categories. `date_added` is stored in the database (set by the approve job; the importer rebuilt it from `git log -p` once).

### Watchlist

The `watchlist` table tracks 1-of-3-criteria candidates. A maintainer adds one from a 1/3 submission (**Add to watchlist**, status `watchlisted`, dispatches `data-changed`). Visitors can **Submit evidence** on `/watchlist` (`POST /api/watchlist/<id>/evidence`, ALTCHA + 10/IP/h) into `watchlist_evidence`; maintainers triage it (accepted/dismissed) on `/admin/watchlist` and can **Promote** a candidate, which queues a fresh submission evaluation. `WATCHLIST.md` and `/watchlist.json` are rendered from the table.

### Graduation pipeline (clearing the 🔵 Emerging & Unverified badge)

"Emerging & Unverified" is a **badge** (`🔵`, `clouds.unverified`), not a category: those entries are published in their real category but flagged as needing verification. Re-checking one goes through the same DB-native pipeline:

```
/graduate/<slug> (site form)  or  browser extension -> POST /api/graduation-requests
   -> graduation_requests(status=queued) + dispatch `evaluate-graduation` {id}; status page /graduate/status/<token>
   -> evaluate-graduation.yml -> evaluate_graduation.py (same evaluate_service()/generate_metadata() as submissions)
      queued -> evaluating -> evaluated | duplicate | failed   (stores score, criteria, report_md, suggested, evaluated_at)
   -> maintainer approves on /admin/graduations/<id> (optionally another category): evaluated -> approving + dispatch `approve-graduation` {id}
   -> approve-graduation.yml -> approve_graduation.py: clears the unverified flag, refreshes score/tags, moves category, approving -> approved in ONE batch -> `data-changed` -> sync-readme
```

- Limits: 5 requests/client/hour (IPv4 address, or the /64 prefix for IPv6; `src/lib/intake/tokens.ts` `rateLimitIdentity`, shared by every rate limit) and at most 3 open requests per cloud. The extension (origin in `EXTENSION_ORIGINS`) skips the ALTCHA check only; every other guard applies, plus a **global cap of 30 ALTCHA-skipped (extension) requests per hour across all clients** (`graduate:extension:global`), because an `Origin` header is trivially forged by a non-browser client.
- **Bridge**: `graduation-request.yml` (+ `scripts/graduation_bridge.py`) turns a legacy `[Graduation] <Name>` issue opened by an old extension version into a `graduation_requests` row (`source=issue-import`), dispatches the evaluation, comments the status URL and closes the issue. Production only; the issue title/body are untrusted. Delete it (cutover Step 6) once the extension release that calls the API has >=90% of installs.
- `scripts/audit_emerging_badges.py` (workflow `Audit Emerging Badges`, `workflow_dispatch` only) re-scores every 🔵 entry in the database and corrects its stored score; it flags but never removes entries scoring below 2/3.
- `scripts/migrate_readme.py` is the one-off tool that restructured the README from the legacy 24 categories into the 5-cloud taxonomy. Don't re-run it on the migrated README.

### Importing data (one-shot, cutover tools)

`scripts/import_to_turso.py` loads README.md, MDX profiles, WATCHLIST.md and (phase 1) GitHub issue evaluations into a database; `--dry-run` uses an in-memory database. `--open-issues-only [--notify-issues]` turns each open `submission` issue into a batch with `source='issue-import'` (idempotent per issue number + normalized URL; commenting/closing issues is a separate opt-in flag). See the cutover runbook.

### Testing

```bash
python3 -m pytest tests -q     # pipeline scripts, DB layer, renderers, Python/TS sync tests
pnpm test                       # vitest: API routes, admin actions, data layer, llms, guards
pnpm check && pnpm lint  # astro check + ESLint
pnpm build                  # SSR build (needs no database)
bash .github/scripts/preview.sh self-test   # preview naming/safety checks used by preview-datum.yml
```

## Notes on stale docs

- `.cursor/rules/*.mdc` were refreshed for the DB-native intake; if a rule contradicts this file, this file wins.
- The older specs under `docs/superpowers/specs/` (2026-03 submission validation, duplicate detection, the phase-1 `turso-migration` design) and `analysis/*.md` are **historical design records**: they still mention issues, PR scripts, the Pages deploy workflow and `public/clouds.json` generators that no longer exist. Cross-check against the code (e.g. `analysis/PROJECT_ANALYSIS.md` describes the retired issue/PR pipeline and a `docs/` site folder that is gone).
- The legacy `submissions.decision` column is still written alongside `status` (the state machine's source of truth) by evaluate/approve/reject/watchlist, but not for queued/failed transitions; `graduation_requests` has no `decision` column, and nothing reads it except `submissions_repo.record_evaluation`; dropping it is an optional follow-up that needs a prod data migration (see the runbook appendix).
