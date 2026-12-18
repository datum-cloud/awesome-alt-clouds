# Per-branch previews on Datum Compute

Status: **not run yet**. Ported from datum.net (`preview-datum.yml`,
`preview-cleanup.yml`, `preview-autoclean.yml`, `.github/scripts/preview.sh` and
its `docs/datum-compute-previews.md`), where the design, basic auth, name limits
and cleanup were verified on 2026-10-21. This repo differs in the image and the
runtime; see [Differences from datum.net](#differences-from-datumnet).

Each branch can get its own URL behind Basic Authentication, to review a design
or content change before it is merged, and its own Turso database
(`alt-clouds-pv-<slug>`), so data and schema changes can be tried without
touching production. `deploy-datum.yml` (one workload,
`awesome-alt-clouds-uk`, deployed from `main`) and GitHub Pages are not touched.

## Use it

Previews are started by hand only: there is no push trigger (a push would run
`preview-datum.yml` and `preview.sh` from the pushed commit with the Turso platform
token and the Datum credentials, so any token able to push a ref could run code with
them). The manual workflows need the files on `main`. Restrict the
`datum-compute-preview` environment to a deployment-branch policy (only the refs you
preview from), and keep branch/tag rulesets such that no automation token can create
or update refs. To remove a preview by hand if the cleanup workflow is unavailable:

```bash
datumctl compute destroy alt-cloud-pv-<slug> --project datum-cloud --yes
datumctl delete secret alt-cloud-pv-<slug>-basic-auth -n default --project datum-cloud
datumctl delete securitypolicy alt-cloud-pv-<slug> -n default --project datum-cloud
```

Deleting a branch or closing its pull request removes its preview (autoclean);
a failed deploy does not. To preview:

1. Actions -> **Preview Datum Compute** -> Run workflow. Pick the branch in
   "Use workflow from" (or type it in `branch`). Leave `project` empty.
2. The run summary (and the `datum-compute-preview` environment) shows the
   `*.datumproxy.net` URL. Open it with the shared preview credentials.
3. Push more commits and run it again: the same workload, URL and database are
   updated (the branch's new migrations are applied; the data is kept). Tick
   `reset_db` to throw the preview's data away and copy production again.
   Previews default to `intake_runner: server`: the admin console evaluates and
   approves inside the request (the **Evaluate** button and the scheduler) instead
   of the GitHub workflows. Pick `actions` to test the workflow path (it needs the
   `PREVIEW_INTAKE_DISPATCH_TOKEN` secret). A preview has its own database and
   `settings` row, so it can run `server` while production still runs `actions`;
   exactly one runner is live per database.
4. When done, run **Preview Datum Compute cleanup** with `action: destroy` and
   the branch, or just delete the branch or close its pull request (autoclean).
   All of them also destroy the
   preview database. `action: list` shows every
   running preview.

Each preview holds one HTTPProxy of the project's quota (25, shared with
datum.net, agents and every other workload), so remove previews you no longer
need.

## How it works

```text
Preview Datum Compute (branch, project, location)
  build job (contents: read, packages: write; no Datum or Turso credentials)
    1. Check the naming rules; derive <slug>, the workload, the database and
       the image tag (`preview.sh names`)
    2. Check out the branch, pnpm install --frozen-lockfile, pnpm build, bun compute/bundle.js
    3. datumctl compute build (Dockerfile.datum) and push
       ghcr.io/datum-cloud/awesome-alt-clouds-compute:preview-<slug>-<sha7>-<run>
  database job (environment datum-compute-preview)
    4. Install the pinned Turso CLI (release tarball, SHA-256 checked)
    5. reset_db: destroy alt-clouds-pv-<slug>. Then create it with
       --from-db alt-cloud unless it exists
    6. Mint a 1-day token for that database, delete the CLI and its settings,
       then check out the branch and run its scripts/db_migrate.py
       (DATA_ENV=preview) with only that token
  deploy job (environment datum-compute-preview)
    7. Check PREVIEW_BASIC_AUTH is set and the image is publicly pullable
    8. Mint a 30-day token for alt-clouds-pv-<slug> (masked), deploy
       alt-cloud-pv-<slug> (unikernel, 1 instance) with TURSO_DATABASE_URL,
       TURSO_AUTH_TOKEN, DATA_ENV=preview and TURSO_ORG, then apply the
       basic-auth Secret + SecurityPolicy in the same step
    9. Check the workload runs the new image
   10. Verify: no credentials -> 401, with credentials -> 200
       (if 8-10 fail or the run is cancelled, `preview.sh failsafe` applies
       basic auth again if the workload does not answer 401 without
       credentials; the workload and the database are always kept. Missing secrets fail in
       "Check inputs", before step 8, and never touch the running preview)
```

| Item              | Name                                      |
| ----------------- | ----------------------------------------- |
| Workload          | `alt-cloud-pv-<slug>`                     |
| Image tag         | `preview-<slug>-<sha7>-<run number>`      |
| Basic-auth Secret | `alt-cloud-pv-<slug>-basic-auth`          |
| SecurityPolicy    | `alt-cloud-pv-<slug>`                     |
| Turso database    | `alt-clouds-pv-<slug>`                    |
| Concurrency group | `alt-cloud-preview-<branch>`              |

`<slug>` is the branch name lowercased with runs of other characters turned
into `-`, cut to fit, plus `-` and 6 hex characters of the SHA-256 of the full
branch name. Workload names are capped at 32 characters (datum.net measured that
38 characters run but answer `503`). Every command that changes or deletes a
resource refuses `awesome-alt-clouds-uk` and any name outside `alt-cloud-pv-`;
`preview.sh self-test` checks this at the start of every job. The database name
uses the same `<slug>` (`preview.sh names` prints it as `db`); every Turso
command in `preview.sh` refuses `alt-cloud` (production) and any name outside
`alt-clouds-pv-`.

## Preview databases

- **Created** on the first deploy of a branch as a copy of production
  (`turso db create alt-clouds-pv-<slug> --from-db alt-cloud`), then migrated
  with the branch's `db/migrations`. Later runs keep the data and only apply new
  migrations.
- **`reset_db`** (workflow_dispatch input, default false) destroys the database
  first, so the run starts from a fresh copy of production. Use it after a
  migration you want to re-run, or when the preview's data has drifted.
- **Written to** by hand only, e.g.
  `TURSO_DATABASE_URL=<preview url> TURSO_AUTH_TOKEN=<token> DATA_ENV=preview python scripts/profile_admin.py set-status <slug> reviewed`.
  The site reads it with a per-deploy 30-day token; `DATA_ENV=preview` makes both
  the site and the Python scripts refuse any host but `alt-clouds-pv-*`.
- **Destroyed** with the preview (cleanup `destroy`, or autoclean when the branch
  is deleted or its pull request closed). A failed destroy is a warning, not a failed run; check
  `turso db list` now and then for leftovers.
- A preview that lives longer than 30 days without a redeploy loses database
  access when its token expires; run the workflow again.

Basic auth is the same pair of resources the console creates: a Secret
`<workload>-basic-auth` with one `.htpasswd` line (`user:{SHA}<base64 sha1>`)
and an Envoy Gateway `SecurityPolicy` on `HTTPRoute/<workload>`. `datumctl` 0.23
has no auth flag on `compute deploy`, so `preview.sh auth` applies them with
`datumctl apply` right after the deploy. A brand-new workload is public for the
short time between the rollout and the policy reaching the edge.

## Differences from datum.net

- **Image.** datum.net builds its Node server with `docker build`. Here the site
  is built on the runner (Node 26, then `bun compute/bundle.js`) and packaged with `datumctl compute build` from `Dockerfile.datum`, exactly as in
  `deploy-datum.yml`. `compute build` runs locally, so the build job needs no
  Datum login and the branch's code never runs next to the Datum credentials.
- **Runtime.** Unikernel, port 3000, one instance, to preview what production
  runs. Unikernel instances have answered `503` for a few minutes after a
  rollout (docs/datum-compute.md), so the authenticated check retries for 6
  minutes instead of 5.
- **Database env.** The server needs `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`,
  `DATA_ENV` and `TURSO_ORG`. They are set with `datumctl compute deploy --env`,
  so the token is visible in the workload spec to anyone who can read workloads
  in the project (it only reaches that preview's database).
- **Prefix.** `alt-cloud-pv-` instead of `datum-net-`, so no existing workload
  in the shared `datum-cloud` project can ever match it.
- **Autoclean** also skips `submission-*` and `graduation-*` branches: the
  submission pipeline creates and deletes one per merged entry, and they never
  have a preview.
- **Build mode.** Previews build like production (`site.config.mjs`
  `preview: false`), so draft MDX profiles are not shown and canonical URLs point
  at www.alt-cloud.org. The `preview: true` mode is for the GitHub Pages fork,
  whose base path (`/awesome-alt-clouds/`) would break on a root URL. Basic auth
  keeps crawlers out.
- **Intake pipeline.** A preview runs the whole intake flow (submit form, graduation
  API, `/admin` admin console) against its own database. It gets Cloudflare's
  a per-deploy ALTCHA signing key, its own `IP_HASH_SALT` and dispatch token, and no
  `SESSION_SECRET`/OAuth settings: the Basic Auth in front is the admin login
  (`ADMIN_AUTH_MODE=preview`, actor `preview:<user>`). Dispatched Actions jobs run the
  **default branch's** workflows against the preview database, and a preview never
  sends `data-changed`, so README/WATCHLIST never mirror a preview.
- **Why the deploy runs twice.** Previews hold **copies of production intake data**
  (submissions, status-page tokens, submitter notes, audit rows). Preview-mode admin
  takes its actor from the `Authorization: Basic` header and checks the password
  itself against `ADMIN_PREVIEW_CREDENTIALS_SHA256` (the SHA-256 of
  `PREVIEW_BASIC_AUTH`; the password never reaches the workload), so it stays closed
  even without the load balancer's Basic Auth. That policy can only be created after
  the first deploy. So pass 1 deploys **without** `ADMIN_AUTH_MODE` (admin answers 503),
  `preview.sh auth` applies the Basic Auth, and pass 2 redeploys the `-o` tag of the
  same image (a new tag, because Datum does not replace an instance whose image tag is
  unchanged) with `ADMIN_AUTH_MODE=preview`, `ADMIN_PREVIEW_CREDENTIALS_SHA256` and `ADMIN_SITE_ORIGIN` (the preview's own
  origin, learned from pass 1). A final probe against the running instance checks the
  Origin rule (own origin -> 303, foreign origin -> 403) and fails the run if it does
  not hold (the preview is kept).

## One-time setup

1. Create the GitHub environment **`datum-compute-preview`** (Settings ->
   Environments). Allow all branches, since previews run from feature branches.
   Add required reviewers if previews should be approved.
2. Add the environment secret **`PREVIEW_BASIC_AUTH`** = `user:password`. There
   is no default: without it the deploy job stops before anything is deployed.
3. Add the environment secret **`PREVIEW_TURSO_API_TOKEN`** (a Turso platform API token
   that can create and destroy databases in the organization) and the
   repository variable **`TURSO_ORG`**. The preview databases must be creatable
   with `--from-db alt-cloud` (same organization, and the same group as
   production if the organization uses several).
4. `DATUM_SA_CREDENTIALS` is already a repository secret (used by
   `deploy-datum.yml`); environment jobs can read it. Set it on the environment
   instead to use a separate service account.
5. For the intake flow add the environment secrets **`PREVIEW_IP_HASH_SALT`**
   (`openssl rand -base64 48`) and **`PREVIEW_INTAKE_DISPATCH_TOKEN`** (a fine-grained
   token with `contents: write` on this repository only, separate from production's
   `INTAKE_DISPATCH_TOKEN`), and optionally the repository variable
   **`EXTENSION_ORIGINS`**. The salt is always required; the dispatch token only
   with `intake_runner: actions`. With `intake_runner: server` (the default) the
   repository secret **`ANTHROPIC_API_KEY`** is required instead, and the
   optional repository variable **`INTAKE_DAILY_EVALUATION_CAP`** (default 200)
   caps evaluations per UTC day.
6. The GHCR package `awesome-alt-clouds-compute` is already public with this
   repository on the Write role (see docs/datum-compute.md). Preview tags go to
   the same package, so **anyone can pull a preview image**, including unmerged
   code. Don't preview a branch whose content must stay private.
7. Merge the three workflows and `.github/scripts/preview.sh` to `main` first.
   GitHub only offers (and accepts) a `workflow_dispatch` run for a workflow
   that exists on the default branch, and autoclean's `delete` and
   `pull_request_target` events also run the default branch's workflow. After that, a preview can be started for
   any branch.
8. Run a preview on a test branch, open the URL, then delete the branch and check
   that autoclean removed it and its database (`turso db list`).

## Security

- **A failed run never removes the preview.** A failed or cancelled deploy runs
  `preview.sh failsafe`: if the preview does not answer `401` without credentials,
  Basic Auth is applied again; if it still does not, the preview stays up (same
  URL) and the step reports an error. Such a preview's **site is public**
  (unmerged code, a copy of production data on public pages); its admin console
  still asks for the Basic password (or JumpCloud), so fix or remove it by hand. A preview is removed only by autoclean (branch
  deleted, pull request closed) or the cleanup workflow.
- **Autoclean on `pull_request_target`.** That event runs with the repository's
  secrets, so autoclean checks out the default branch only, never the pull
  request's code, and acts only on pull requests whose head is in this repository
  (a fork's branch name could match one of ours).
- **Shared project credentials.** The service account can change any workload in
  `datum-cloud`; the workflows protect the others only with name checks. A
  separate preview project with its own service account removes that risk (set
  the `project` input or the `DATUM_PROJECT` variable).
- **Forks.** Every job has `if: github.repository == 'datum-cloud/awesome-alt-clouds'`.
- `workflow_dispatch` runs the workflow from the selected ref, so a branch can
  change the workflow itself. Only people with write access can run it, and the
  deploy credentials sit behind the environment.
- **Turso platform token.** `PREVIEW_TURSO_API_TOKEN` can destroy any database in the
  organization, including production. It is only given to steps that run the
  pinned Turso CLI from the workflow ref through `preview.sh` (which refuses
  `alt-clouds`), never to a step that runs the branch's code; the branch's
  migrations run with a 1-day token for the preview database only.
- Never register a preview URL as a webhook target; basic auth covers the whole
  load balancer.
