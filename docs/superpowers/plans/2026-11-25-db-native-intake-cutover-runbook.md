# DB-native intake: cutover runbook

Plan: `2026-11-25-db-native-intake.md` (Task 9, Steps 1-4 and 6). Spec: `../specs/2026-11-25-db-native-intake-design.md`.

Everything in the repository is already committed (code, workflows, docs). This runbook is the part that needs **you**: it creates secrets, changes production data, deploys and changes repository settings. Nothing in it was run on your behalf. Work through it in order and tick the boxes. Each step says what it touches and how to roll it back.

Conventions: `$ORG` is your Turso organization (`vars.TURSO_ORG`), `$REPO` is `datum-cloud/awesome-alt-clouds`. Commands that talk to production are marked **PROD**. Never paste a token into a chat, an issue, a PR or a shell history you share: use `read -s` or a password manager.

## 0. Pre-requisites and ordering

| #   | Requirement                                                                                                                                                                         | Why                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.1 | **Phase 1 (Turso migration) is live in production** (site reads Turso, `sync-readme.yml` works, `TURSO_*` secrets exist, `deploy-datum.yml` last run green).                         | Phase 2 adds tables to that database and changes its token to read-write.                                                                                     |
| 0.2 | The phase-2 code lives on a release branch/PR (`move-to-turso`) that is **NOT merged yet**. Steps 2.2 and 2.3 run from a checkout of that branch; the merge to `main` happens at 3.0, after the migrations are verified. | `repository_dispatch` always runs the **default branch's** workflow files (ruling R10): the evaluate/approve/sweep workflows only work after the merge, so queued rows and preview-dispatched jobs wait for 3.0. |
| 0.3 | Migrations **`0002_intake.sql` and `0003_graduation_eval.sql` are applied to the production database and VERIFIED before the merge to `main`** (Step 2.2). `deploy-datum.yml` also has an "Apply database migrations" step before the rollout as a safety net, so no deploy can run new code on an unmigrated database. | The new server queries `submissions.status`, `graduation_requests.suggested`, `evaluated_at` etc. Once the secrets exist the fail-fast check passes, so the merge itself deploys the new server. |
| 0.4 | The GitHub App (`APP_ID` / `APP_PRIVATE_KEY`) is installed on this repo with **Contents: write** (and Issues: write for the bridge).                                               | The Actions jobs send `data-changed`, push the README commit and run the sweep with the App token.                                                            |
| 0.5 | You can edit repository secrets/variables, org-level fine-grained token policy (if the org restricts them), the Cloudflare account, GitHub OAuth apps, and run `turso`/`gh` locally. |                                                                                                                                                               |

Recommended order (do not reorder):

```
1  Secrets, OAuth app, ALTCHA key, dispatch token        (nothing user-visible changes yet;
                                                              do NOT merge to main before step 2.2 is verified)
2.1 Backup  ->  2.2 Migrate PROD (0002 + 0003) and VERIFY with a SELECT   (the safety gate)
2.3 Import open issues (dry-run first; NO --notify-issues yet)
3.0 Merge to main  ->  deploy-datum.yml migrates (no-op) and deploys the new server
3.2 Live end-to-end checks   ->  only when green:
2.4 --notify-issues (comment the status links + close the issues)
4  Repo settings (issue templates, labels)
6  (later) delete the graduation bridge
```

Optional belt and braces while you work through steps 1-2: `gh workflow disable deploy-datum.yml --repo datum-cloud/awesome-alt-clouds`, then `gh workflow enable deploy-datum.yml ...` right before step 3.0. Not required once 2.2 is verified, because the deploy workflow now migrates before it rolls anything out.

Optional preview rehearsal before touching production: section 3.6 on a preview of the release branch exercises the site, the forms, the admin console and the two-pass deploy against a throw-away database. It cannot exercise evaluation/approval end to end before the merge, because dispatched jobs run `main`'s workflows (R10).

## 1. Secrets, variables, OAuth app, ALTCHA key (Plan Step 1)

**Touches:** GitHub repository settings, a new GitHub OAuth app, a new ALTCHA signing key, a new fine-grained token. **No production behaviour changes until Step 3 deploys.**

### 1.1 What to create

GitHub forbids secret/variable names that start with `GITHUB_`, so the repository name differs from the runtime variable the server reads (the workflow maps one to the other).

| Repository name                 | Kind                 | Runtime variable                     | Where it is used                       | How to create                                                                                                    |
| ------------------------------- | -------------------- | ------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `TURSO_AUTH_TOKEN_RW`           | secret (exists)      | `TURSO_AUTH_TOKEN` (prod workload)   | `deploy-datum.yml`, all Actions jobs   | Already used by the sweep/approve jobs. **Now also given to the production workload** (see 1.3).                 |
| `TURSO_DATABASE_URL`, `TURSO_ORG` | secret / variable (exist) | same                              | deploy + jobs                          | Unchanged.                                                                                                        |
| `ALTCHA_HMAC_KEY`               | **secret**           | `ALTCHA_HMAC_KEY`                    | `deploy-datum.yml`                     | `openssl rand -hex 32`. Signs the self-hosted ALTCHA bot check (1.4); no third-party account. |
| `IP_HASH_SALT`                  | **secret**           | `IP_HASH_SALT`                       | `deploy-datum.yml`                     | `openssl rand -base64 48`. Changing it later resets every rate-limit/abuse hash.                                  |
| `SESSION_SECRET`                | **secret**           | `SESSION_SECRET`                     | `deploy-datum.yml`                     | `openssl rand -base64 48` (the server requires >= 32 bytes). Rotating it signs every admin out.                   |
| `ADMIN_OIDC_ISSUER`, `ADMIN_OIDC_CLIENT_ID` | **variable** (or secret) | same | `deploy-datum.yml` | The JumpCloud OIDC app (redirect URI `https://www.alt-cloud.org/awesome/callback`). Public values; the workflow falls back to secrets of the same name. The issuer must be `https://`. |
| `ADMIN_OIDC_CLIENT_SECRET` | **secret** | same | `deploy-datum.yml` | Same JumpCloud app. |
| `ADMIN_EMAIL_DOMAINS`, `ADMIN_OIDC_ALLOWED_GROUPS`, `ADMIN_OIDC_GROUPS_CLAIM` | variables (optional) | same | `deploy-datum.yml` | Defaults: `datum.net`, any staff in the groups bound to the app, `groups`. |
| `INTAKE_DISPATCH_TOKEN`         | **secret**           | `GITHUB_DISPATCH_TOKEN`              | `deploy-datum.yml` (the **site** server) | Fine-grained token (1.5): **contents: write on this repo only**. Optional while production runs `INTAKE_RUNNER: server` (only `data-changed`; without it README.md/WATCHLIST.md update on the nightly sync), required with `actions`.                                                  |
| `EXTENSION_ORIGINS`             | **variable**         | `EXTENSION_ORIGINS`                  | `deploy-datum.yml`, `preview-datum.yml` | `chrome-extension://<32-char-extension-id>` (comma separated for several). Take the id from the Chrome Web Store / `chrome://extensions`. **Only extension origins**: never `https://...`, `*` or `null`. The deploy workflow rejects other shapes. |
| `APP_ID`, `APP_PRIVATE_KEY`     | secrets (exist)      | -                                    | Actions jobs                           | The GitHub App; must have Contents: write (0.4). The jobs' dispatch token is the App token (R11), not the site token. |

Preview-only (environment **`datum-compute-preview`**, see `docs/datum-compute-previews.md`):

| Name                            | Kind                 | How                                                                                           |
| ------------------------------- | -------------------- | --------------------------------------------------------------------------------------------- |
| `PREVIEW_IP_HASH_SALT`          | environment secret   | `openssl rand -base64 48` (separate from production).                                         |
| `PREVIEW_INTAKE_DISPATCH_TOKEN` | environment secret   | A **second** fine-grained token, same scope as 1.5 (GitHub cannot scope `repository_dispatch` finer). Separate so you can rotate/revoke it alone. |

Previews do **not** get `SESSION_SECRET` or OAuth settings (they use Basic Auth: `ADMIN_AUTH_MODE=preview`) and generate a fresh ALTCHA signing key on every deploy (`preview-datum.yml`). A preview never receives a production secret or the production Turso token.

### 1.2 GitHub OAuth app (admin sign-in)

**Touches:** your GitHub org/account settings. **Rollback:** delete the OAuth app.

1. GitHub -> Settings (the org that should own it) -> Developer settings -> OAuth Apps -> **New OAuth App**.
2. Application name: `alt-cloud.org admin`. Homepage URL: `https://www.alt-cloud.org`.
3. **Authorization callback URL: `https://www.alt-cloud.org/awesome/callback`** (exactly; the server builds its `redirect_uri` from its own configured site origin, so it must match).
4. Create it, note the **Client ID**, then **Generate a new client secret** and copy it once. Scope requested at sign-in is `read:user` only.

### 1.3 Production Turso token: READ-ONLY -> READ-WRITE (the key security change)

Until now the production workload held the **read-only** token (`TURSO_AUTH_TOKEN_RO`), so a compromised workload could not modify data. After this cutover `deploy-datum.yml` gives it **`TURSO_AUTH_TOKEN_RW`**, because the server itself now writes submissions, graduation requests, evidence, rate-limit rows, admin approvals (status changes, profile status) and the audit log.

What that implies:

- Anyone who can run code in the workload or read its environment can **modify or delete production data**. The write paths are guarded (ALTCHA, rate limits, size caps, the OAuth allowlist, strict state-machine CAS), but the token itself is full read-write on the database.
- Turso tokens are per database: this token cannot touch other databases. The previews keep their own per-preview databases and never get it.
- Keep a recent backup/branch point of `alt-cloud` before the first deploy (`turso db create alt-clouds-backup-$(date +%Y%m%d) --from-db alt-cloud`) and know how to rotate: `turso db tokens invalidate alt-cloud` then create a new token and update `TURSO_AUTH_TOKEN_RW`.
- The old `TURSO_AUTH_TOKEN_RO` secret is no longer used anywhere: `deploy-datum.yml` uses the read-write token and `sync-readme.yml` mints its own one-day read-only token per run with `TURSO_API_TOKEN` (`turso db tokens create alt-cloud --read-only`). Delete it if it still exists.
- If the existing `TURSO_AUTH_TOKEN_RW` was created with an expiry, check it (`turso db tokens` does not list them; check your records) and recreate without a near expiry: `turso db tokens create alt-cloud`.

### 1.4 ALTCHA signing key (production)

The public forms' bot check is ALTCHA, a self-hosted proof of work (`src/lib/intake/altcha.ts`, `GET /api/altcha`); there is no third-party account. Create the key with `openssl rand -hex 32 | tr -d '\n' | gh secret set ALTCHA_HMAC_KEY`. Rotating it only invalidates the challenges open at that moment (10 minutes). Rollback: delete the secret.

### 1.5 Dispatch token (the site server's `GITHUB_DISPATCH_TOKEN`)

The server calls `POST /repos/datum-cloud/awesome-alt-clouds/dispatches` (best effort; the sweep covers failures). GitHub's fine-grained token permission for that endpoint is **Contents: write** (repository permission "Contents", access "Read and write"; verify the wording against GitHub's current docs for "Create a repository dispatch event", it has been renamed before). Nothing else is needed.

1. GitHub -> Settings -> Developer settings -> Personal access tokens -> **Fine-grained tokens** -> Generate new token.
2. Resource owner: `datum-cloud` (the org may need to allow fine-grained tokens and may require approval). Repository access: **Only select repositories** -> `awesome-alt-clouds`.
3. Repository permissions: **Contents: Read and write**; leave everything else "No access".
4. Expiration: pick a date you will calendar for rotation (the dispatch fails open: when it expires submissions stay `queued` until the sweep, which uses the App token, picks them up, so expiry degrades gracefully but should still be rotated).
5. Create it twice if you want separate production/preview tokens (recommended; see the preview table above).

**This is a repository WRITE credential held by internet-facing servers.** `contents: write` is what `repository_dispatch` needs, but it also lets the holder push commits and branches to the repository (and create tags/releases). Both the production workload (`INTAKE_DISPATCH_TOKEN`) and every preview workload (`PREVIEW_INTAKE_DISPATCH_TOKEN`) hold one, so treat a leaked workload environment as a repository write compromise. Required mitigations:

- **The dispatch tokens must be unable to create or update ANY ref: every branch and every tag, not just `main` and `v*`.** Add repository rulesets (Settings -> Rules -> Rulesets) that target **all branches** and **all tags** and restrict creation, update and deletion, with **only maintainers and the GitHub App on the bypass list** (the App pushes the README/WATCHLIST commits). Reason: workflows triggered by a push or tag run the pushed commit's code, and a leaked workload environment would otherwise let its holder push a branch or tag that runs code with deploy/preview secrets (`deploy-datum.yml` deploys on `main` pushes and `v*` tags; the preview workflow has no push trigger any more, but other refs are still a risk surface). Require pull requests on `main` (no direct pushes).
- **Confirm the `datum-compute-preview` GitHub environment has a deployment-branch policy** (Settings -> Environments -> datum-compute-preview -> Deployment branches and tags) that restricts which refs can use its secrets (`TURSO_API_TOKEN`, `DATUM_SA_CREDENTIALS`, the preview dispatch token): selected branches/tags only, never "All branches". Do the same for any other environment that holds production secrets. Tick this explicitly in section 4.
- Scope the token to **this repository only** (never "All repositories") and grant nothing but Contents.
- Preview workloads hold their **own, separate token** (`PREVIEW_INTAKE_DISPATCH_TOKEN`) so you can revoke it independently of production.
- **Rotation / suspected compromise:** revoke the token in GitHub, create a new one, update the secret (`gh secret set INTAKE_DISPATCH_TOKEN` / the preview environment secret) and **redeploy** (`deploy-datum.yml` / `preview-datum.yml`): the workload only learns the new value at deploy time. Until then dispatch fails open (rows stay `queued` and the sweep, which uses the App token, recovers them).

### 1.6 Set them (copy-paste)

```bash
REPO=datum-cloud/awesome-alt-clouds

# variables (public values)
gh variable set ADMIN_OAUTH_CLIENT_ID   --repo $REPO --body '<oauth client id>'
gh variable set ADMIN_GITHUB_LOGINS     --repo $REPO --body 'login1,login2'
gh variable set EXTENSION_ORIGINS       --repo $REPO --body 'chrome-extension://<32-char-id>'

# secrets (gh prompts, nothing lands in shell history)
openssl rand -hex 32 | tr -d '\n' | gh secret set ALTCHA_HMAC_KEY --repo $REPO
gh secret set ADMIN_OAUTH_CLIENT_SECRET   --repo $REPO
gh secret set INTAKE_DISPATCH_TOKEN       --repo $REPO
openssl rand -base64 48 | gh secret set IP_HASH_SALT   --repo $REPO
openssl rand -base64 48 | gh secret set SESSION_SECRET --repo $REPO

# preview environment
openssl rand -base64 48 | gh secret set PREVIEW_IP_HASH_SALT --repo $REPO --env datum-compute-preview
gh secret set PREVIEW_INTAKE_DISPATCH_TOKEN --repo $REPO --env datum-compute-preview
```

`deploy-datum.yml` fails fast, before building, naming every empty required value. `ADMIN_GITHUB_LOGINS` and `EXTENSION_ORIGINS` contain commas: if you list several, confirm after the deploy (3.4) that the workload received all of them, because `datumctl compute deploy --env` parsing of commas is not verified.

**Rollback for Step 1:** delete the secrets/variables, the OAuth app and the tokens. No production behaviour has changed yet.

## 2. Migrate production and import open issues (Plan Step 2)

**Touches:** the production Turso database (**PROD**). **Rollback:** restore from the backup database made in 2.1 (`alt-clouds-pre-intake-<date>`) (the migrations are additive: new tables and columns only, nothing is dropped or rewritten except the status backfill in `0002`, which only fills the new `status` column from `decision`).

### 2.1 Take a backup

```bash
turso db create alt-clouds-pre-intake-$(date +%Y%m%d) --from-db alt-cloud
```

### 2.2 Apply migrations 0002 and 0003 (PROD)

Run from a checkout of the **release branch / PR head** (`move-to-turso`), **not `main`**: `main` does not contain migrations 0002/0003 or the `--open-issues-only` importer until the merge at 3.0, so on `main` `db_migrate.py` would print "up to date" and the import would fail. Export the production env only in this shell (use `read -s` for the token) and close it afterwards:

**First push the branch** (it may exist only locally; `git pull --ff-only` on an unpushed branch fails or silently says "up to date") and open/refresh the PR: `git push -u origin move-to-turso`. A dirty working tree blocks `git switch`: commit or stash first. Then check that what you are about to run against production is what is on the PR: `git rev-parse HEAD` must equal the PR head SHA shown on GitHub (`gh pr view --json headRefOid -q .headRefOid`); stop if they differ.

```bash
cd awesome-alt-clouds && git fetch origin && git switch move-to-turso && git pull --ff-only
git rev-parse HEAD    # compare with the PR head SHA before running anything against production
git log -1 --oneline
ls db/migrations      # MUST list 0002_intake.sql and 0003_graduation_eval.sql; stop if not
grep -c open-issues-only scripts/import_to_turso.py   # must be >= 1
python3 -m pip install --user --break-system-packages requests
read -rs TURSO_AUTH_TOKEN; export TURSO_AUTH_TOKEN
export TURSO_DATABASE_URL='libsql://alt-cloud-<org>.turso.io' TURSO_ORG='<org>' DATA_ENV=production
python3 scripts/db_migrate.py     # expect: applied 0002_intake, applied 0003_graduation_eval
python3 scripts/db_migrate.py     # expect: up to date
```

**Verify before going on (read-only; this is the gate for the merge in 3.0):**

```bash
turso db shell alt-cloud "SELECT version FROM schema_migrations ORDER BY version"
# expect exactly: 0001_init, 0002_intake, 0003_graduation_eval   (0001 is phase 1)
```

The DB guard refuses any host that does not start with `alt-cloud-<org>.` when `DATA_ENV=production`. The migrations are idempotent via `schema_migrations`. **Run the dry run of 2.3 from the same branch checkout before anything else touches production. Do not merge to `main` (which deploys the new server) before this has succeeded and the SELECT above lists all three versions.** If you skip it, `deploy-datum.yml` migrates for you before the rollout, but you lose the chance to check first.

### 2.3 Import the open issues

`import_to_turso.py --open-issues-only` creates one batch per OPEN issue labelled `submission` (`source='issue-import'`), one `submissions` row per URL: `queued`, or `evaluated` when the evaluation bot already commented (the latest bot "Evaluation Results" comment per URL is parsed). URLs go through the same public-URL rules as the form and names through the README-safe rules; anything unsafe is **skipped with a printed reason** (an unsafe evaluation name only drops the evaluation: the row is queued for a fresh one). It is idempotent (keyed on issue number + normalized URL), never comments on or closes an issue unless you pass `--notify-issues`, and skips pull requests and URLs that are already listed.

```bash
export GH_TOKEN="$(gh auth token)"      # read access to issues on $REPO is enough for the dry run

# 1. Dry run: in-memory database, prints what it WOULD do, writes nothing (ignores DATA_ENV/TURSO_*)
python3 scripts/import_to_turso.py --open-issues-only --dry-run

# 2. Real import into production (still no GitHub writes)
python3 scripts/import_to_turso.py --open-issues-only
#    output ends with: batches=N rows=M already_imported=0 skipped=K notified=0

# 3. Re-run to prove idempotency: expect batches=0 rows=0 already_imported=M
python3 scripts/import_to_turso.py --open-issues-only
```

Run all three commands from the same release-branch checkout and shell as 2.2. Imported `queued` rows wait until the merge at 3.0 puts the new workflows on `main`; after that the sweep picks them up (rows older than 10 min are re-dispatched, so within ~25 min worst case) or immediately with **Re-dispatch** in the admin console / `gh workflow run sweep.yml --repo $REPO`. `evaluated` rows appear in the admin queue; their description is empty (the old bot comment has none), so fill it in before approving. 

Rows that phase 1 already imported for an open issue (bot-evaluated URLs, no batch) are **adopted**: they get an `issue-import` batch in the same transaction and keep their status (an `evaluated` row stays `evaluated`, never requeued), so every open issue ends up with a status page. A re-run adopts nothing new. The summary line reports `adopted=N`.

**Do not pass `--notify-issues` yet.** It comments the status-page URL and closes the issue; do that only in 2.4, after the new server is deployed and the 3.2 checks passed, so submitters never get a link to a server that is not live and a rollback never leaves closed issues pointing at dead links.

**Before the real import (step 2 above), record which phase-1 rows will be adopted** (they have an issue number and no batch yet; the dry run also prints them as "adopted into a new batch"):

```bash
turso db shell alt-cloud "SELECT id, issue_number FROM submissions WHERE issue_number IS NOT NULL AND batch_id IS NULL ORDER BY id"
```

Keep that list (`<ADOPTED_IDS>`, comma separated). **Rollback for 2.3 (only before the merge at 3.0, while nothing has processed the imported rows):** the import only created `submission_batches` rows with `source='issue-import'`, new `submissions` rows inside them, and set `batch_id` on the adopted phase-1 rows. Undo in this order in a Turso shell: first un-adopt (so those rows are not deleted), then delete only the rows the import created and that are still untouched, then the now-empty import batches. Audit rows stay.

```sql
UPDATE submissions SET batch_id = NULL WHERE id IN (<ADOPTED_IDS>);
DELETE FROM submissions
 WHERE batch_id IN (SELECT id FROM submission_batches WHERE source = 'issue-import')
   AND status IN ('queued', 'evaluated');
DELETE FROM submission_batches
 WHERE source = 'issue-import'
   AND id NOT IN (SELECT batch_id FROM submissions WHERE batch_id IS NOT NULL);
```

If `<ADOPTED_IDS>` was empty, skip the first statement. If any imported row already moved on (approved, rejected, ...) its batch stays, which is intended: do not delete rows an admin already acted on. After 3.0, do not run this: the imported rows are live.

**Freeze between 2.3 and 3.0:** the old issue workflows are still live on `main` until the merge, so a submission opened as a GitHub issue after the import is not in the database. Either avoid accepting submissions between 2.3 and 3.0 (merge promptly), or re-run `python3 scripts/import_to_turso.py --open-issues-only` right after 3.0 (it is idempotent and only picks up new issues).

## 3. Deploy and verify (Plan Step 3)

**Touches:** the production Datum workload (**PROD**), live site behaviour. **Rollback:** redeploy the previous good `v*` tag with `deploy-datum.yml` (workflow_dispatch from that tag; other refs, `main` included, are skipped); the migrations stay (additive and ignored by old code). If the read-write token is the concern, redeploy an older ref, which still uses the read-only secret only if `TURSO_AUTH_TOKEN_RO` still exists, so keep it until you are done.

### 3.0 / 3.1 Merge and deploy

Merge to `main` (this does not deploy), then publish a release: `gh release create <next v* tag> --repo $REPO --target main --generate-notes`. Its `v*` tag runs `deploy-datum.yml` (a manual run also only does anything from a `v*` tag: from any other ref, `main` included, the job is skipped, by design, so an unreleased commit can never migrate or deploy to production). The "Check the runtime settings" step must pass, then "Apply database migrations" (a no-op after 2.2), build, rollout and the smoke test. The smoke test only reads public routes: it does NOT prove that intake works, which is what 3.2 is for.

```bash
gh workflow run deploy-datum.yml --repo $REPO --ref <the new v* tag>   # only if the tag push did not start it
gh run watch --repo $REPO
```

### 3.2 End-to-end checks (production)

Use real, harmless URLs you control (or a clearly fake provider you will delete). Record each result.

- [ ] **Submit -> evaluated within 5 min.** Submit one URL at <https://www.alt-cloud.org/submit/>. You get a status page link (`/submit/status/<token>`). Within 5 minutes the page shows the evaluation (criteria, score). Check Actions: an `Evaluate Submission` run triggered by `repository_dispatch`.
- [ ] **Admin sign-in.** <https://www.alt-cloud.org/awesome> redirects to GitHub, back to `/awesome/callback`, and lands on the queue. A GitHub user not in `ADMIN_GITHUB_LOGINS` is refused.
- [ ] **Approve -> on `/list/` within 60 s and the README commit lands.** Approve the test submission (fill in name/description/category). The status goes `approving` -> `approved`; the cloud appears on <https://www.alt-cloud.org/list/> within 60 s (60 s in-process cache); `sync-readme.yml` commits README.md (and WATCHLIST.md) to `main` shortly after (`git log -1 --format=%an -- README.md` is the bot).
- [ ] **Graduation request.** Pick a 🔵 cloud (or temporarily mark a test cloud unverified), open `/graduate/<slug>/`, submit. It reaches `evaluated` within 5 minutes on `/graduate/status/<token>`; approve it in `/awesome/graduations/<id>`; the badge clears on `/list/` within 60 s and README updates.
- [ ] **Dispatch recovery by the sweep (actions runner only).** The sweep has no schedule while production runs `INTAKE_RUNNER=server`; run it by hand (`gh workflow run sweep.yml`). It re-dispatches rows older than 10 min. Procedure: set the repo secret `INTAKE_DISPATCH_TOKEN` to a deliberately invalid value, run `deploy-datum.yml`, submit a test URL, confirm no `Evaluate Submission` run appears and the row stays `queued`. Then restore the real token, redeploy, and either run `gh workflow run sweep.yml`. The row must go `evaluating` -> `evaluated`. (The sweep uses the App token, not the site token.)
- [ ] **Clean up the test rows.** Cloud: in the admin console there is no delete; use the Turso shell on production: `DELETE FROM clouds WHERE url = '<test url>';` (profiles/tags cascade) then re-run `sync-readme.yml`. Keep the `audit_log` rows (they are the audit trail). Delete the test `submissions`/`graduation_requests` rows only if you want them gone from the queue; the audit rows stay.

### 2.4 Notify and close the imported issues (only after 3.2 is green)

Run this from an up-to-date checkout that contains `scripts/import_to_turso.py` (after the merge that is `main`; the release branch may already be deleted), and **re-export the production env first** (`TURSO_AUTH_TOKEN` via `read -rs`, `TURSO_DATABASE_URL`, `TURSO_ORG`, `DATA_ENV=production`, plus `GH_TOKEN` with issue write access): the shell from 2.2 was closed.

```bash
# Needs GitHub write access to issues. Comments the private status-page URL, adds the label
# `migrated-to-db`, closes the issue. Skips issues already labelled `migrated-to-db`, so a
# re-run is safe. Includes the issues whose rows were adopted.
python3 scripts/import_to_turso.py --open-issues-only --notify-issues
```

After this the old issue workflows are gone from `main`: a closed issue is final. See 3.5 for what that means for rollbacks.

### 3.3 Things the diff review could not verify (live checks)

Each of these was flagged as unverifiable from the code. Do them once, record the result.

- [ ] **`POST /api/awesome/submissions` reaches Astro on the Bun server and is admin-only.** `compute/server.js` routes `POST /api/*` to Astro (it used to answer 405 for every non-GET). Without a session, `curl -si -X POST https://www.alt-cloud.org/api/awesome/submissions -H 'Content-Type: application/json' -d '{}'` must be refused (401/403), not 405 and not 400; the old `/api/submissions` is gone (404). Submitting from `/awesome/submit` while signed in works.
- [ ] **Envoy appends the client address; the rate-limit key is not client-controlled.** The server uses the **rightmost** `X-Forwarded-For` entry. Verify on a **preview**. The ALTCHA check runs before the rate limit, so use the graduation endpoint with the extension `Origin` (which skips only that check; `EXTENSION_ORIGINS` must be set) and the slug of any Emerging & Unverified cloud: send 6 requests with a different spoofed header each time and expect the 6th to return **429**:

  ```bash
  for i in 1 2 3 4 5 6; do
    curl -s -o /dev/null -w "%{http_code}\n" -u "$PREVIEW_BASIC_AUTH" \
      -H "X-Forwarded-For: 10.0.0.$i" -H 'Content-Type: application/json' \
      -H 'Origin: chrome-extension://<extension id from EXTENSION_ORIGINS>' \
      -d '{"slug":"<an unverified slug>"}' \
      "$PREVIEW_URL/api/graduation-requests"
  done        # expect 201 x3, 409 x2 (3 open requests per cloud), then 429 (a trusted header would never give 429)
  ```

  If the 6th is not 429 the platform does not append the address as the rightmost entry: stop and fix `clientIp()` before relying on the limit. (Do this on a preview database; the rows it creates are junk.)

- [ ] **Astro `checkOrigin` on a cross-origin `text/plain` POST.** The API parses JSON regardless of `Content-Type`, so a cross-site "simple request" could reach it unless Astro's origin check blocks it. `curl -si -X POST https://www.alt-cloud.org/api/submissions -H 'Origin: https://evil.example' -H 'Content-Type: text/plain' -d '{}'`: expect **403** (blocked by `checkOrigin`). If it reaches the handler (400), the submit/evidence endpoints are open to cross-site form posts (ALTCHA still applies; admin mutations have their own Origin check): decide whether to add an explicit check.
- [ ] **Load balancer strips a client-supplied `Authorization` on previews.** `ADMIN_AUTH_MODE=preview` trusts the Basic Auth the load balancer enforces. `curl -si -H 'Authorization: Basic Zm9vOmJhcg==' "$PREVIEW_URL/awesome"` must be **401** from the LB (never reach the app). Also confirm that production (`ADMIN_AUTH_MODE` unset) never honours it: `curl -si -H 'Authorization: Basic Zm9vOmJhcg==' https://www.alt-cloud.org/awesome` redirects to the GitHub login (302), not the queue.
- [ ] **Live CORS preflight for the extension.** `curl -si -X OPTIONS https://www.alt-cloud.org/api/graduation-requests -H 'Origin: chrome-extension://<id>' -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type'` returns 204/200 with `Access-Control-Allow-Origin: chrome-extension://<id>` (exactly that origin, not `*`) and `Vary: Origin`. The same request with `Origin: https://evil.example` must return **no** `Access-Control-Allow-Origin`.
- [ ] **ACAO behaviour elsewhere.** `/api/watchlist/*/evidence` currently also gets `Access-Control-Allow-Origin: *` from `compute/http.js` (the generic rule); `/awesome/*` and `/api/awesome/*` must have **no** ACAO header. `curl -sI https://www.alt-cloud.org/awesome | grep -i access-control` prints nothing. `/awesome` must also send `Cache-Control: private, no-store`.
- [ ] **Migration order was respected.** `turso db shell alt-cloud "select version from schema_migrations order by version"` lists `0002_intake` and `0003_graduation_eval` and the new site works (no `no such column: suggested`).
- [ ] **`EXTENSION_ORIGINS` really is set on the workload.** The preflight check above proves it from the outside; also `datumctl get workload awesome-alt-clouds-uk -n default --project datum-cloud -o json | jq '[.. | strings] | any(startswith("chrome-extension://"))'` -> `true`. If you listed several origins/logins, confirm all of them arrived (the comma-splitting of `--env` is unverified).
- [ ] **Profile flip-to-draft cache staleness.** Flipping a reviewed profile to `draft` in `/awesome/profiles` invalidates only the in-process cache. Pages are served `public, max-age=300, stale-while-revalidate=3600`, so a shared cache (CDN/edge) can serve the unpublished page for up to ~65 minutes (the admin screen says the in-process cache refreshes within ~60 s, which is true per instance but not the shared-cache lifetime). Know this before unpublishing something urgent; purge the edge cache if you need it gone now.
- [ ] **Session logout is stateless.** `POST /api/awesome/logout` only clears the cookie in that browser. A copied cookie stays valid up to **7 days**. To revoke every session at once, rotate `SESSION_SECRET` (all admins sign in again).
- [ ] **GitHub login rename takeover risk.** The allowlist is by **login string**, not numeric GitHub id. If an admin renames their account and someone else registers the old login, that person can sign in. Keep `ADMIN_GITHUB_LOGINS` in sync when people rename, remove departed people promptly, and consider enforcing 2FA in the org. (Making the session/allowlist id-based is a deferred follow-up.)
- [ ] **App token scoping.** `graduation-request.yml`, `approve-graduation.yml`, `sweep.yml` and `evaluate-*.yml` request an installation token without narrowing permissions, so each gets everything the App has. Review the App's repository permissions (Contents: write, Issues: write for the bridge only) and drop anything else. Adding `permission-*` inputs to `actions/create-github-app-token` is a deferred hardening.
- [ ] **Previews and dispatch.** A preview holds a repo-wide dispatch token (separate secret). The server derives `target` from the database host, so a preview cannot ask for `target: production` through the app, but a compromised preview could call the GitHub API directly with that token and forge a production dispatch. The jobs are CAS-safe (they only touch rows already `queued`/`approving` in production), so the impact is bounded. Accepted in the spec; rotate `PREVIEW_INTAKE_DISPATCH_TOKEN` if a preview is ever suspect.

### 3.4 Confirm the workload env

```bash
datumctl get workload awesome-alt-clouds-uk -n default --project datum-cloud -o json \
  | jq -r '[.. | objects | select(has("name") and has("value")) | .name] | unique'   # names only, never print values
```

Expect: `ADMIN_GITHUB_LOGINS DATA_ENV EXTENSION_ORIGINS GITHUB_DISPATCH_TOKEN GITHUB_OAUTH_CLIENT_ID GITHUB_OAUTH_CLIENT_SECRET ALTCHA_HMAC_KEY IP_HASH_SALT SESSION_SECRET TURSO_AUTH_TOKEN TURSO_DATABASE_URL TURSO_ORG` (and no `ADMIN_AUTH_MODE`/`ADMIN_SITE_ORIGIN`). If the JSON shape differs, inspect it by hand but do not paste values anywhere.

### 3.5 Roll back a bad deploy

`gh workflow run deploy-datum.yml --repo $REPO --ref <last good v* tag>` (the workflow only runs from a `v*` tag; from any other ref, `main` included, it is skipped). Data is unaffected, and migrations never need a down-migration (they are additive; old code ignores new tables/columns).

**Know what an old-server rollback means after cutover:** the issue workflows (evaluate-submission/split/approve by comment) are gone from `main`, and once 2.4 ran the open issues are closed. An old-server rollback therefore has **no working intake** after 3.0: the old code expects issues that no longer drive anything. Do not roll back to the pre-phase-2 server to "restore" intake. Instead: (a) even before 2.4, after the 3.0 merge the issue workflows are already gone from `main`, so an old-server rollback has no issue evaluation either: it only restores the old read-only site, not intake (the open issues stay open and unprocessed; nothing was announced to submitters yet); (b) after 2.4, fix forward on the new code (redeploy the last good phase-2 ref), and if the site must be quiet meanwhile, note that ALTCHA has no "invalid key" switch (the server both signs and checks the challenges, so a new key still works); to stop new submissions roll back to the last good ref or, in actions mode, temporarily `gh workflow disable` the evaluate workflows; (c) never reopen the migrated issues by hand: the rows live in the database with their status links. If the new flow wrote rows you want gone, see the cleanup SQL above.

### 3.6 Preview rehearsal (do this first if you can)

```bash
gh workflow run preview-datum.yml --repo $REPO -f branch=<branch>
```

`preview-datum.yml` deploys **twice**. Pass 1 has no `ADMIN_AUTH_MODE`, so the admin console fails closed (503); the Basic Auth on the load balancer is applied right after (`preview.sh auth`); pass 2 redeploys the **`-o` tag of the same image** (Datum does not replace an instance whose image tag is unchanged, so an env-only change would likely not roll) with `ADMIN_AUTH_MODE=preview` and `ADMIN_SITE_ORIGIN` set to the preview's own origin (learned from pass 1: the URL is generated). The step "Probe admin origin check" then POSTs to `/api/awesome/logout` on the **running** instance: the preview's origin must give 303 and `https://evil.example` 403; the workflow fails (and destroys the preview) otherwise. Admin sign-in on a preview is the Basic Auth login (actor `preview:<user>`). R10 still applies: dispatched jobs run `main`'s workflows, so phase 2 must be on `main` for evaluation/approval to run against the preview database; `data-changed` is never sent from a preview. Previews hold **copies of production intake data** (submissions, status tokens, notes, audit rows), which is why preview-mode admin must never be on before Basic Auth is.

Unverified Datum behavior (flagged, not assumed): that a new image tag with only env changes rolls the instance (the design relies on it; the probe proves it per run), and the `-o` retag via `docker buildx imagetools create` being pullable anonymously (the deploy job checks it).

## 4. Repository settings (Plan Step 4)

**Touches:** repository settings. **Rollback:** re-create the template/labels.

- [ ] Remove any issue template that creates `submission` issues (`.github/ISSUE_TEMPLATE/*`; none are in the repository, but check Settings -> General -> Issues -> "Set up templates" and any org-level `.github` repository). Keep a generic "Report an issue" (the footer link `REPO_ISSUES_URL` goes to `issues/new/choose`) for site bugs.
- [ ] Optionally disable or delete the old labels `submission`, `ready-to-approve`, `needs-review`, `watchlist`, `rejected` (not needed any more). Keep `migrated-to-db` (created by `--notify-issues`). Keep `graduation-request`/`graduation-ready` only while the bridge exists.
- [ ] Branch protection/rulesets: the bot pushes README/WATCHLIST commits to `main` with the App token, so the App must stay on the bypass list (see 1.5 for the all-refs requirement).
- [ ] Verify the repository check from the plan is clean:

  ```bash
  grep -rnE "ISSUE_BODY|ISSUE_NUMBER|issues/new" scripts src .github
  ```

  Expected hits: only `.github/workflows/graduation-request.yml`, `scripts/graduation_bridge.py` (the bridge) and `src/lib/site-links.ts` (`REPO_ISSUES_URL`, the footer link).

- [ ] Delete `TURSO_AUTH_TOKEN_RO` if it still exists (nothing reads it; `sync-readme.yml` mints its own read-only token).
- [ ] Rulesets cover **all branches and all tags** (create/update/delete restricted; only maintainers and the GitHub App bypass), so the dispatch tokens cannot create or update any ref, see 1.5.
- [ ] The `datum-compute-preview` environment has a deployment-branch policy restricting which refs can use its secrets (1.5).

## 5. Done checklist

- [ ] All Step 3.2 boxes ticked, all 3.3 boxes recorded.
- [ ] Old `TURSO_AUTH_TOKEN_RO` removed; backup branch from 2.1 kept for a few weeks.
- [ ] Calendar reminders: dispatch-token expiry (production and preview), OAuth client secret rotation policy, `SESSION_SECRET` rotation policy.
- [ ] Commit message for any follow-up fix: `chore(intake): retire issue-based intake` (plan Step 5; the repository commits already carry the code).

## 6. Later: delete the graduation bridge (Plan Step 6)

When the browser-extension release that calls `POST /api/graduation-requests` reaches **>= 90% of installs**:

```bash
git rm .github/workflows/graduation-request.yml scripts/graduation_bridge.py tests/test_graduation_bridge.py
```

Then remove the bridge paragraph from `CLAUDE.md`, drop `ISSUE_*` mentions from `.cursor/rules/python-scripts.mdc` (local), and the `rg` check becomes: only `src/lib/site-links.ts` matches. Until then the bridge turns a legacy `[Graduation] <Name>` issue into a request row, comments the status URL and closes the issue (if the DB is down it exits 1 and leaves the issue open with no comment: re-run the workflow).

## Appendix A. Rollback summary

| Step                       | What changed                             | Roll back                                                                          |
| -------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| 1 secrets/OAuth/ALTCHA/tokens | repo settings, third-party apps    | delete them; nothing live depended on them yet                                     |
| 2.2 migrations             | additive schema (0002, 0003)             | restore the 2.1 backup database (old code ignores the new objects, so usually no rollback needed) |
| 2.3 import                 | `source='issue-import'` batches/rows     | SQL delete (section 2.3); reopen issues if `--notify-issues` was used              |
| 3.1 deploy                 | workload code + env + RW token           | redeploy last good phase-2 ref (an old-server rollback has no working intake after 3.0; see 3.5) |
| 2.4 notify/close issues    | comments + closed issues + label         | not reversible in practice; do it only after 3.2 is green                           |
| 4 repo settings            | templates/labels                         | recreate                                                                           |

## Appendix B. Known deferred minors (consciously not fixed)

From the per-task reviews (the ledger is gitignored scratch). **Worth fixing before merge** are flagged. Everything else is low-risk and tracked here.

### Worth fixing before merge

- **T7 #1: `EXTENSION_ORIGINS` accepts any scheme** (`src/lib/intake/extension.ts`). A misconfigured `https://...` entry silently disables the ALTCHA check for that origin. Restrict to `chrome-extension://`/`moz-extension://` plus an id pattern. (Mitigated only at deploy time by the check in `deploy-datum.yml`; the server itself does not enforce it.)
- **T7 #5: tag wipe on graduation approval.** When `normalize_classification` drops every suggested tag (`suggested.tags = []`) approval sets the cloud's tags to `()`. Keep the existing tags when the suggestion has none.
- **T7 #6: stale-read overwrite in `approve_graduation`.** It reads the cloud outside the batch and then UPDATEs name/url/description/date_added from that stale read, which can lose a concurrent edit. Use a narrow `UPDATE` of score/unverified/category/tags `WHERE unverified = 1`.

### Task 1 (schema/state machine)

- `transition()` post-batch nonce read can raise `DbError` after a committed transition ("unknown outcome", documented).
- Audit payload omits the written fields; the nonce is stored permanently.
- Missing tests: graduation transitions, `get_graduation`, `get_batch_submissions`, unknown-field `ValueError`, no audit row on illegal transition.
- Sync-test regex is fragile to comments/`=` in the TS type and does not compare `STATUSES`.
- Legacy `decision` goes stale for rows moved by `transition()` (the column stays; dropping it needs a prod data migration and a check of every phase-1 reader: optional follow-up).

### Task 2 (dispatch/tokens)

- Prod dispatch target accepts any non-pv `*.turso.io` host (not the specific prod DB name); host fallback uses `lastIndexOf("-")` and a regex that allows a trailing hyphen.
- `fields` undefined vs JSON null differs between Python and TS.
- `normalizeUrl` accepts any scheme (callers must use `checkPublicUrl`).
- `createBatch` readback is a separate execute; tests cover only prod target/db stripping, not forged/odd hosts.

### Task 3 (submissions API)

- A 409 duplicate returns another visitor's stored pending URL (path/query) as `cloud.url`; should return the bare domain.
- Duplicate check not atomic; in-batch dedupe by exact URL only (`a.com` vs `www.a.com/x`); `failed` excluded from non-terminal; per-URL full scan.
- Rate limit keys the full IPv6 address (a /64 rotates); fixed window boundary allows up to 10; `rate_limits` is never pruned; failed captchas do not count; a 409 costs one hit.
- The ALTCHA check runs before the rate limit; it is local (no outbound call), and a payload is accepted once (replays are refused).
- `server.js` adds `Access-Control-Allow-Origin: *` on API responses; `isApiPost` tests the raw path (`/api/../submit/`).
- Test fixture lacks IDN/trailing-dot/userinfo/IPv6 (WHATWG punycode vs Python `urlparse` parity unproven); status-page links lack `noreferrer`; Content-Length precheck/exact-cap/lying-length paths untested.

### Task 4 (evaluation job)

- `_ip_is_public` treats `::/96` IPv4-compatible, `64:ff9b::/96` NAT64 and `::ffff:0:0:0/96` SIIT addresses embedding private v4 as public; residual DNS-rebind window in the fetcher (no IP pinning).
- Final `transition()` return value ignored (misleading log if the sweep requeued meanwhile).
- No `timeout-minutes` on the evaluate/sweep workflows; sweep App token unscoped (add `permission-contents: write`); `dispatch.py` hard-codes the repo (use `GITHUB_REPOSITORY`).
- `preview.sh` `PREVIEW_DB_TOKEN_EXPIRY` grep is line-based; no test that the status probe uses the guard or handles a final transition failure.
- `evaluate_service` callers (graduation) now get `UnsafeUrlError` for private URLs.

### Task 5 (admin auth)

- `dbEnvProblem` uses optional `assertAdmin?.()` (a stale bundle silently skips the startup check).
- `findStatic` runs before the middleware (add an `isAdminPath` guard); server-produced 405/400/5xx on admin paths lack `private`/`X-Robots-Tag`; consider the `__Host-` cookie prefix.
- Session stores the login, not the numeric GitHub id (rename takeover); logout is stateless (7-day cookie).
- Middleware ignores a non-root base (GitHub-Pages-style preview profile only); no test for `ADMIN_SITE_ORIGIN`.
- `/awesome/login` and `/awesome/callback` skip `requireAdmin`, so an invalid `ADMIN_SITE_ORIGIN` gives a 500 instead of 503 there (startup refuses anyway); an invalid http override on production is refused (503), not ignored; `/awesome/login` is not rate limited.
- Load balancer must strip a client `Authorization` on previews (live check 3.3).

### Task 6 (approve job)

- Non-dict `overrides`/`suggested` blob raises `AttributeError` uncaught: the row stays `approving` and the sweep loops.
- An already-approved no-op re-run does not re-send `data-changed`; a lost HTTP response after commit gives "already approved" exit 0 without `data-changed` (the nightly sync is the safety net).
- `prerender.test.ts` scans only `.astro`/`.ts` and matches a commented-out export.
- Clearing a field in the admin form falls back to the suggestion; concurrency group keyed on the raw id string (`07` vs `7`).
- `sync-readme.yml` does not validate bullets before committing.
- Python/TS URL rules diverge outside the fixture (TS percent-decodes/punycodes, stricter); length UTF-16 vs code points; fixtures lack URL cases for `"`, `\`, U+2029/U+0085.
- CAS-lost/atomicity tests run on `SqliteDb` only (`HttpDb` verified by reading); an empty suggested name is rejected by TS but falls back to `sub.name` in Python.
- Stale sweep dispatch for a non-approving row exits 1 (a red run, by design).

### Task 7 (graduation)

- `graduation-request.yml`/`approve-graduation.yml` App token unscoped (add `permission-issues`/`permission-contents`).
- The bridge has no rate limit beyond the 3-open cap (pre-existing exposure); with the DB down it exits 1 and leaves the issue open with no comment (re-run).
- Re-evaluating a `failed` row skips the 3-open cap; `failed` does not count toward the cap and cannot be rejected directly (re-evaluate first).
- `evaluate_graduation` ignores the final `transition()` return; a 5xx on the CORS route loses ACAO.
- (T7 #10 bidi override characters: fixed in T8.)

### Task 8 (watchlist/profiles/redispatch)

- `promote()` has no `findListedDuplicate` check (an already-listed candidate queues an evaluation that ends `duplicate`; the watchlist row is never removed).
- `_url_variants` matches `watchlist.url` by raw spelling vs the WHATWG-normalized `sub.url` (host case/fragment/port/IDN can leave a watchlist row behind).
- `EVALUATING_STALE_MINUTES = 30` is a copy of `sweep.py` (add a parity test).
- The evidence route comment says "no CORS" but `compute/http.js` adds `ACAO *`, and the handler parses JSON regardless of Content-Type (same as `/api/submissions`).
- Profile flip to draft only invalidates the in-process cache (shared cache can serve the page ~65 min; see 3.3); `loadWatchlistRows` comment is wrong.

### Cutover-specific

- Imported `evaluated` rows have no description (the old bot comment has none): fill it in before approving.
- `preview-datum.yml` relies on a new image tag (`-o`) rolling the instance in pass 2 (unverified Datum behavior; the origin probe fails the run if it did not).
- Comma-separated `EXTENSION_ORIGINS`/`ADMIN_GITHUB_LOGINS` through `datumctl compute deploy --env` are unverified (check in 3.3/3.4).
- Optional follow-up: drop the legacy `submissions.decision` column (needs a production data migration and a check of every phase-1 reader).
- Optional follow-up: delete `analysis/PROJECT_ANALYSIS.md` or rewrite it for the new pipeline (it still describes the retired issue/PR flow and is marked historical in `CLAUDE.md`).
- README entry bullets can no longer be changed by pull request (the render overwrites them): there is no admin UI for editing an existing cloud yet; corrections are made in the database.
