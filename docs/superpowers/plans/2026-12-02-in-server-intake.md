# In-server intake Implementation Plan

> **STATUS: REVISED 2026-12-02 (manual evaluate).** Phase 0 showed a Datum instance freezes timers while idle, so there is no runner, timer or cron. Evaluation runs inside the admin's "Evaluate" request (the instance is awake while a request is open); approval stays manual and in-request. Task 0 is replaced by Task 0b (measure the proxy request timeout) and the runner task (8) by the Evaluate action. Spec: "Decision 2" at the end of the design document.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a maintainer evaluate submissions and graduation requests with an "Evaluate" button inside the Astro/Bun server, apply approvals inside the admin request, and retire the GitHub Actions evaluate/approve path and its dispatch token, with exactly one path live at any time.

**Architecture:** The admin's Evaluate click claims a `queued` row by compare-and-set and evaluates it inside that request with a TypeScript port of `scripts/evaluate_submission.py` (SSRF-safe fetch cascade, heuristics, Claude, classification); there is no background worker. Approve ports `scripts/approve_submission.py` into one atomic batch run in the `POST /api/awesome/...` request. `INTAKE_RUNNER=server|actions` selects the live path; the cutover PR flips it and deletes the Actions path.

**Tech Stack:** TypeScript (Astro SSR on Bun, vitest), `@libsql/client`, Anthropic Messages API over `fetch`, `node-html-parser`; Python only for the recorder/shadow harness and the scripts that stay.

**Spec:** `docs/superpowers/specs/2026-12-02-in-server-intake-design.md`

## Global Constraints

- Exactly one runner is live: `INTAKE_RUNNER` is `server` or `actions` (default `actions` until Task 13); any other value refuses to start.
- Evaluation model `claude-haiku-4-5-20251001`; profile model `claude-sonnet-5`; prompts and criteria ported verbatim from the Python scripts (criteria keys `pricing`, `self_service`, `sla`).
- Evaluation runs inside the admin Evaluate request (no worker, timer or cron: idle Datum instances freeze). Deadline per evaluation = measured proxy request timeout (Task 0b) minus 20 s, at most 170 s. An `evaluating` row older than 10 minutes (its request died) can be re-evaluated: CAS back to `queued`, then evaluate. "Evaluate all queued" handles at most 3 rows per click.
- State changes are compare-and-set plus an `audit_log` row in one batch (`transition()` in `src/lib/intake/repo.ts`); `approving -> approved` is the FIRST statement of the approve batch and strict.
- SSRF: public IPs only, every redirect re-checked, at most 5 hops, size and time caps; fetch limited to ports 80/443.
- Raw IPs are never stored; the model key never appears in a response, log line, `last_error` or the audit log (`last_error` is truncated to 500 chars).
- README-safe text rules (`src/lib/readme-text.ts`) and slugify (`src/lib/clouds.ts`) are reused, not forked; shared fixtures live in `tests/fixtures/intake/` and are asserted from Python and TS.
- Existing catalogue entries are never re-evaluated by this work. A preview never touches production data (`db-guard` stays).
- New server env: `ANTHROPIC_API_KEY` (separate production and preview keys). Removed at cutover: `INTAKE_DISPATCH_TOKEN`, `PREVIEW_INTAKE_DISPATCH_TOKEN`; `GITHUB_DISPATCH_TOKEN` stays optional, only for `data-changed`.
- Tests: `npm test`, `python3 -m pytest tests -q`, `npm run check && npm run lint` must pass at every commit.

## Review Focus

1. A submitted URL whose host is, or resolves (including through DNS64/NAT64 `64:ff9b::/96`) or redirects to, a private/loopback/link-local/metadata address: never fetched, row ends `failed` with a safe message (Task 2, Task 7).
2. A model answer or page text containing `[ ] < >`, control characters or instructions: never reaches a README bullet; approve rejects it (Task 7, Task 9).
3. Two admins (or two instances) clicking Evaluate on the same row: exactly one evaluation, one model spend (Task 8).
4. Server restart or proxy cut mid-evaluation or mid-approve: the row is not stuck forever (re-evaluate after 10 minutes) and is not evaluated twice concurrently (Task 8, Task 9).
5. Daily cost cap reached: the click is refused with the reason, rows stay `queued`, no model call is made (Task 8).
6. Model API down, slow or returning non-JSON: row `failed` with a truncated `last_error` and no key in it (Task 3, Task 7).

---

### Task 0b: Measure the proxy request timeout (throwaway)

Phase 0 already settled outbound access (passes) and idle timers (fail, see the spec). What is still unknown is how long a single admin request may stay open in front of `/api/awesome/*`, which sets the deadline of Task 8.

**Files:**
- Local branch `spike/in-server-intake` (commit `d2e01b7`, route `src/pages/api/awesome/spike.ts` with `?sleep=N`), never merged; cherry-pick `a710dcb` (probe fix) onto it first.
- Modify: `docs/superpowers/specs/2026-12-02-in-server-intake-design.md` (add the measured value to "Phase 0 results")

**Interfaces:**
- Produces: `REQUEST_TIMEOUT_SECONDS`, the longest sleep that still answered 200; Task 8 uses `min(170, REQUEST_TIMEOUT_SECONDS - 20)` as the evaluation deadline.

- [ ] **Step 1: Push the spike branch and dispatch** `gh workflow run preview-datum.yml --ref spike/in-server-intake`; expect the run to finish `success` (the probe fix is in) and a preview URL in the summary.
- [ ] **Step 2: The maintainer runs** `curl -su USER:PASS -m 400 -o /dev/null -w '%{http_code} %{time_total}s\n' "$U/api/awesome/spike?sleep=N"` for N = 60, 120, 150, 300, and reports the code and time of each. Expected: 200 up to some N, then a 5xx or a cut connection.
- [ ] **Step 3: Record** the value in the spec. If even N=60 is cut, the manual evaluate cannot run in one request: stop and bring the maintainer the options (shorter steps, or evaluation in Actions).
- [ ] **Step 4: Clean up** with `preview-cleanup.yml` (`action: destroy`, branch `spike/in-server-intake`), delete the remote spike branch, and have the maintainer drop the preview Turso database.
- [ ] **Step 5: Commit** the spec update: `docs(spec): measured proxy request timeout`.

### Task 1: Runner mode switch

**Files:**
- Create: `db/migrations/0004_settings.sql`, `src/lib/intake/mode.ts`, `src/lib/intake/mode.test.ts`, `scripts/lib/intake_mode.py`, `tests/test_intake_mode.py`
- Modify: `src/lib/intake/dispatch.ts`, `scripts/evaluate_submission.py`, `scripts/approve_submission.py`, `scripts/evaluate_graduation.py`, `scripts/approve_graduation.py`, `scripts/sweep.py`

**Interfaces:**
- Produces (TS): `intakeRunnerMode(env?: NodeJS.ProcessEnv): "server" | "actions"` (throws on any other value); `publishRunnerMode(mode): Promise<void>` (upserts `settings.key='intake_runner'`).
- Produces (Py): `server_mode_active(db: Db) -> bool`.

- [ ] **Step 1: Failing tests.** `mode.test.ts`: unset -> `"actions"`; `"server"` -> `"server"`; `"both"` throws. `dispatch.test.ts`: in `server` mode `dispatch("evaluate-submission", …)` and `approve-*` make no `fetch` call. `test_intake_mode.py`: each script's `main()` returns 0 without touching rows when the `settings` row says `server`.
- [ ] **Step 2: Run to confirm they fail** (`npm test -- mode dispatch`, `pytest tests/test_intake_mode.py`).
- [ ] **Step 3: Implement** the migration (`settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`), the TS and Python helpers, the early exit in the five scripts, and the dispatch short-circuit for `evaluate-*`/`approve-*` events only (`data-changed` is unaffected).
- [ ] **Step 4: Run all tests** and `python3 scripts/db_migrate.py` against a fresh `local.db`.
- [ ] **Step 5: Commit** `feat(intake): INTAKE_RUNNER switch so only one runner is live`.

### Task 2: SSRF-safe fetch

**Files:**
- Create: `src/lib/intake/evaluate/safe-fetch.ts`, `src/lib/intake/evaluate/safe-fetch.test.ts`, `tests/fixtures/intake/unsafe_urls.json`
- Modify: `tests/test_url_safety.py` (assert the same fixture against `assert_public_url`)

**Interfaces:**
- Consumes: `checkPublicUrl(raw: string): UrlCheck` from `src/lib/intake/guard.ts`.
- Produces: `class UnsafeUrlError extends Error`; `safeFetch(url: string, opts?: { method?: "GET" | "HEAD"; timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> }): Promise<{ status: number; url: string; headers: Headers; body: string }>` (defaults 15000 ms, 2 MiB).

- [ ] **Step 1: Fixture and failing tests.** `unsafe_urls.json` lists URLs with `safe: boolean` (loopback, `10.x`, `169.254.169.254`, `[::1]`, `0.0.0.0`, decimal/hex IP forms, `file:`, userinfo, port 8080, a hostname resolving to `127.0.0.1`, a redirect from a public host to `http://169.254.169.254/`, and NAT64 addresses: `64:ff9b::` + a public IPv4 (e.g. `64:ff9b::808:808`) is SAFE, `64:ff9b::7f00:1` and `64:ff9b::a00:1` (embedded loopback/private IPv4) are UNSAFE, a bare IPv4 literal host is refused). Tests: unsafe -> rejects with `UnsafeUrlError` and no connection is made; 6th redirect hop rejects; body over `maxBytes` is truncated, not buffered whole.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** `safeFetch`: manual redirect loop (max 5), re-check each hop with `checkPublicUrl` plus a DNS lookup of all A/AAAA records that must all be public (an address in `64:ff9b::/96` is judged by the IPv4 it embeds, never rejected as reserved: on Datum every IPv4-only site resolves through DNS64 into that prefix), ports 80/443 only, stream the body with a byte cap. Apply the DNS-pinning outcome recorded in Task 0.
- [ ] **Step 4: Run TS and Python tests** (both read `unsafe_urls.json`).
- [ ] **Step 5: Commit** `feat(intake): SSRF-safe fetch for server-side evaluation`.

### Task 3: Claude client

**Files:**
- Create: `src/lib/intake/evaluate/llm.ts`, `src/lib/intake/evaluate/llm.test.ts`

**Interfaces:**
- Produces: `callClaude(req: { model: string; system?: string; prompt: string; maxTokens: number; webSearch?: boolean; signal?: AbortSignal }): Promise<{ text: string; stopReason: string }>`; `class LlmError extends Error` (message never contains the key); `extractJson(text: string): unknown` (accepts fenced or bare JSON, throws `LlmError` otherwise).

- [ ] **Step 1: Failing tests** with `fetch` mocked: success returns concatenated text blocks; HTTP 429/5xx retried twice then `LlmError`; a response body or error that echoes the key is redacted in the thrown message; `extractJson` handles a fenced block and rejects prose.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** with plain `fetch` to `https://api.anthropic.com/v1/messages` (`x-api-key` from `process.env.ANTHROPIC_API_KEY`, `anthropic-version: 2023-06-01`); `webSearch` adds the web search tool as `evaluate_with_claude` does. No SDK (bundle size).
- [ ] **Step 4: Run tests.**
- [ ] **Step 5: Commit** `feat(intake): minimal Claude Messages client`.

### Task 4: Page fetch cascade

**Files:**
- Create: `src/lib/intake/evaluate/fetch-page.ts`, `src/lib/intake/evaluate/fetch-page.test.ts`

**Interfaces:**
- Consumes: `safeFetch`, `callClaude`.
- Produces: `type FetchedPage = { html: string; text: string; finalUrl: string; source: "jina" | "direct" | "web_search" }`; `fetchPageWithFallback(url: string): Promise<FetchedPage>`; `probeUrl(url: string): Promise<boolean>` (HEAD then GET, as `_probe_url`).

- [ ] **Step 1: Failing tests** mirroring `scripts/lib/fetcher.py`: Jina result with meaningful content wins; empty Jina falls to direct fetch; direct failure falls to web_search; all three failing throws; a Jina URL is built only from a URL that passed `checkPublicUrl`.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** the three-stage cascade with the Python thresholds (`_soup_has_meaningful_content`, `timeout=15`, `retries=2`).
- [ ] **Step 4: Run tests.**
- [ ] **Step 5: Commit** `feat(intake): three-stage page fetch cascade`.

### Task 5: Heuristics and golden recorder

**Files:**
- Create: `src/lib/intake/evaluate/heuristics.ts`, `src/lib/intake/evaluate/heuristics.test.ts`, `scripts/record_eval_fixtures.py`, `tests/fixtures/eval/` (recorded cases)
- Modify: `package.json` (add `node-html-parser`)

**Interfaces:**
- Produces: `checkPricing(page: FetchedPage): Promise<Criterion>`, `checkSelfService(page): Promise<Criterion>`, `checkSla(page): Promise<Criterion>`, `extractCompanyName(url: string, page: FetchedPage): string` (`Criterion` from `src/lib/intake/criteria.ts`).

- [ ] **Step 1: Write `record_eval_fixtures.py`** that runs the Python `check_pricing_page`, `check_self_service`, `check_production_indicators` and `extract_company_name` over saved HTML files and writes `tests/fixtures/eval/<case>.json` (`html`, `url`, `expected`). Record at least: transparent pricing, no pricing, self-service signup, login-only, status page present, JS-only page, 1/3 result.
- [ ] **Step 2: Failing TS test** that loads every fixture and asserts `passed` and `name` per criterion plus the company name.
- [ ] **Step 3: Implement** the three checks and the name extractor, porting indicator lists and link-matching patterns verbatim.
- [ ] **Step 4: Run tests.**
- [ ] **Step 5: Commit** `feat(intake): TS heuristics with Python-recorded golden fixtures`.

### Task 6: Classification and evaluateService

**Files:**
- Create: `src/lib/intake/evaluate/classify.ts`, `src/lib/intake/evaluate/evaluate-service.ts`, `src/lib/intake/evaluate/evaluate-service.test.ts`, `src/lib/intake/evaluate/report.ts`

**Interfaces:**
- Consumes: heuristics, `callClaude`, `src/lib/taxonomy.ts`.
- Produces: `normalizeClassification(data: unknown): string[]` (fail-open: invalid tags dropped, as `normalize_classification`); `evaluateService(url: string): Promise<{ score: number; criteria: Criterion[]; metadata: { name?: string; description?: string; category?: string; tags: string[] } | null; pageContent: string; companyName: string }>`; `renderResultMarkdown(result, metadata): string`.

- [ ] **Step 1: Failing tests** with `callClaude` mocked from recorded Claude answers added to the fixtures (extend `record_eval_fixtures.py` to store the Python run's `report_md`, `score`, `category`, `tags`): TS output equals the recorded values for every case; an invalid tag is dropped with a warning, a workload tag on a non-Workload category is dropped; a model answer that is not JSON gives `metadata: null` and the call still returns the heuristic result.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** by porting `generate_metadata_with_claude`, `evaluate_with_claude`, `evaluate_service` and `generate_single_result_markdown` (Claude only; no Qwen).
- [ ] **Step 4: Run tests.**
- [ ] **Step 5: Commit** `feat(intake): TS evaluateService and classification`.

### Task 7: Evaluate one submission row

**Files:**
- Create: `src/lib/intake/evaluate/evaluate-row.ts`, `src/lib/intake/evaluate/evaluate-row.test.ts`

**Interfaces:**
- Consumes: `transition`, `findListedDuplicate`, `evaluateService`, `renderResultMarkdown`, `normalizeUrl`.
- Produces: `evaluateSubmissionRow(id: number, deps?: { evaluate?: typeof evaluateService }): Promise<"evaluated" | "duplicate" | "failed" | "skipped">`.

- [ ] **Step 1: Failing tests** against an in-memory test DB (`src/lib/data/test-db.ts`): a queued row becomes `evaluated` with `name`, `score`, `criteria` (`{pricing, self_service, sla}` booleans), `category`, `tags`, `report_md`, `suggested`, `evaluated_at`, and an `evaluate.finish` audit row; an exact-domain duplicate becomes `duplicate` with the report; a row not `queued` returns `skipped` and changes nothing; an `UnsafeUrlError` or `LlmError` becomes `failed` with `last_error` of at most 500 chars that contains no key (set `ANTHROPIC_API_KEY=sk-test-123` and assert absence); fuzzy-name and watchlist notes are appended to `report_md`.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** as a port of `evaluate_row` using `transition(..., "queued", "evaluating", { actor: "evaluate", action: "evaluate.start" })` first, with the same actions and fields.
- [ ] **Step 4: Run tests.**
- [ ] **Step 5: Commit** `feat(intake): evaluate a submission row in the server`.

### Task 8: The Evaluate action

**Files:**
- Create: `src/lib/admin/evaluate.ts`, `src/lib/admin/evaluate.test.ts`
- Modify: `src/lib/admin/submissions.ts` and `src/lib/admin/graduations.ts` (`reevaluate` becomes the Evaluate action in server mode), `src/pages/api/awesome/submissions/[id].ts`, `src/pages/api/awesome/graduations/[id].ts`, `src/pages/awesome/submissions/[id].astro`, `src/pages/awesome/graduations/[id].astro`, `src/pages/awesome/index.astro` ("Evaluate all queued"), `src/lib/admin/redispatch.ts` and `src/pages/api/awesome/redispatch.ts` (removed in server mode)

**Interfaces:**
- Consumes: `evaluateSubmissionRow(id: number): Promise<"evaluated" | "duplicate" | "failed" | "skipped">` (Task 7), `evaluateGraduationRow(id)` (Task 10), `intakeRunnerMode()` (Task 1), `transition`.
- Produces: `evaluateNow(table: Table, id: number, actor: string, opts?: { deadlineMs?: number; dailyCap?: number; now?: () => number }): Promise<Result>` (`Result` from `src/lib/admin/submissions.ts`); `evaluateAllQueued(table: Table, actor: string, opts?: { limit?: number }): Promise<Result>` (limit default 3); env `INTAKE_DAILY_EVALUATION_CAP` (default 200) counted from `audit_log` rows with `action='evaluate.start'` since 00:00 UTC.

- [ ] **Step 1: Failing tests** (`evaluate.test.ts`, mocked `evaluateSubmissionRow`, in-memory DB): a `queued` row is evaluated and the result carries the new status; a row in any other status answers conflict and calls nothing; an `evaluating` row 11 minutes old is requeued (CAS + audit) and evaluated, one 9 minutes old answers conflict; with the daily count at the cap the click is refused with a message and nothing is called; an evaluation passing `deadlineMs` ends the row `failed` with `last_error` set and the click answers an error that does not contain the key; two concurrent `evaluateNow` calls on one row call the evaluator once; `evaluateAllQueued` evaluates at most `limit` rows, oldest first; the Evaluate controls are rendered only when `intakeRunnerMode()` is `server` (page test beside the existing `prerender.test.ts` style).
- [ ] **Step 2: Run to confirm failure** (`npx vitest run src/lib/admin/evaluate.test.ts`): Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `evaluateNow` and `evaluateAllQueued`, wire the existing admin routes and pages (a spinner while the request is open, the row's new status or error afterwards), remove the Re-dispatch button in server mode. Every `/api/awesome/*` route keeps `prerender = false` and the Origin check.
- [ ] **Step 4: Run all tests** (`npm test && npm run check && npm run lint`): Expected: pass.
- [ ] **Step 5: Commit** `feat(admin): Evaluate button runs the evaluation inside the request`.

### Task 9: Approve inside the request

**Files:**
- Create: `src/lib/intake/approve/approve-job.ts`, `src/lib/intake/approve/approve-job.test.ts`, `src/lib/intake/approve/cloud-stmts.ts`, `src/lib/intake/approve/profile.ts`
- Modify: `src/lib/admin/submissions.ts` (`approve`), `src/pages/api/awesome/submissions/[id].ts`

**Interfaces:**
- Consumes: `transition` with `extra`, `slugify` from `src/lib/clouds.ts`, `readme-text.ts`, `callClaude`.
- Produces: types `CloudRow` and `ProfileRow` (fields as in `scripts/lib/clouds_repo.py` and `scripts/lib/profiles_repo.py`), exported from `cloud-stmts.ts` and `profile.ts`; `insertCloudStmts(row: CloudRow, slug: string): Stmt[]`, `upsertDraftProfileStmts(profile: ProfileRow, cloudUrl: string): Stmt[]` (never overwrites), `buildProfile(service: ServiceInput, opts?: { timeoutMs?: number }): Promise<ProfileRow | null>` (null on timeout or error), `approveSubmission(row: SubmissionRow, actor: string, overrides: Overrides): Promise<Result>` (message and `profile: "created" | "skipped"` in the result).

- [ ] **Step 1: Failing tests:** an `evaluated` row with valid overrides ends `approved` with the cloud, its tags, a DRAFT profile, the watchlist row removed and `cloud_id` set, all in ONE batch; a lost CAS (row changed meanwhile) writes nothing; a name containing `[x]` or `<` is refused and the row returns to `evaluated` with `last_error`; a profile timeout still creates the cloud and reports `profile: "skipped"`; an existing profile is not overwritten; a duplicate URL in `clouds` is refused.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** the port of `approve_one`, `validate_new_cloud`, `insert_cloud_stmts`, `upsert_profile_stmts` and `build_profile` (profile prompt ported from `generate_cloud_profile.py`, model `claude-sonnet-5`). Order inside the single batch: strict `approving -> approved` first, then cloud, tags, profile, watchlist removal, `cloud_id` back-link. Use the `transition` `extra` hook so every dependent write carries the guard. After a successful commit call `dispatch("data-changed", {})` best effort (it already no-ops without `GITHUB_DISPATCH_TOKEN`, so the nightly sync is the fallback); a failure of that call never fails the approve.
- [ ] **Step 4: Run tests.**
- [ ] **Step 5: Commit** `feat(admin): approve submissions inside the request`.

### Task 10: Graduation evaluate and approve

**Files:**
- Create: `src/lib/intake/evaluate/evaluate-graduation.ts`, `src/lib/intake/approve/approve-graduation.ts` and their `.test.ts` files
- Modify: `src/lib/intake/runner.ts`, `src/lib/admin/graduations.ts`

**Interfaces:**
- Produces: `evaluateGraduationRow(id: number): Promise<"evaluated" | "duplicate" | "failed" | "skipped">`, `approveGraduation(row: GraduationRow, actor: string, category?: string): Promise<Result>`.

- [ ] **Step 1: Failing tests** ported from `tests/test_evaluate_graduation.py` and `tests/test_approve_graduation.py` (already-verified cloud report, tags kept when the model's are invalid, category move, unverified flag cleared, score refreshed, one atomic batch, lost CAS writes nothing).
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** by porting `evaluate_graduation.py` and `approve_graduation.py` (`graduate_cloud_stmts`); the Evaluate action also handles `graduation_requests`.
- [ ] **Step 4: Run tests.**
- [ ] **Step 5: Commit** `feat(intake): graduation evaluate and approve in the server`.

### Task 11: Parity harness

**Files:**
- Create: `scripts/parity_shadow.py`, `docs/superpowers/plans/2026-12-02-in-server-intake-parity-report.md` (generated)
- Test: `tests/test_parity_shadow.py`

**Interfaces:**
- Produces: `python3 scripts/parity_shadow.py --urls urls.txt --out report.md` which copies the target preview DB to a scratch DB, runs the Python evaluator and the TS evaluator (`node`/`bun` entry `scripts/ts-evaluate.ts`) on the same URLs on the COPY, and writes a side-by-side table of score, criteria, category and tags with each difference flagged.

- [ ] **Step 1: Failing test** that a fake pair of outputs with one differing include/exclude outcome is flagged `BLOCKER` and a tag-only difference is flagged `minor`.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** the script; it refuses a production database URL (reuse `resolve_target`/`db-guard`).
- [ ] **Step 4: Run it** on a preview copy with about 10 URLs (known good, 1/3, duplicate, unreachable); attach the report; the maintainer decides. Replay check: all fixtures from Tasks 5-6 already pass in CI.
- [ ] **Step 5: Commit** `test(intake): shadow parity harness and report`.

### Task 12: Deploy wiring and docs for the server path

**Files:**
- Modify: `.github/workflows/deploy-datum.yml`, `.github/workflows/preview-datum.yml`, `docs/datum-compute-previews.md`, `CLAUDE.md`

**Interfaces:**
- Consumes: new secrets `SERVER_ANTHROPIC_API_KEY` (repo) and `PREVIEW_ANTHROPIC_API_KEY` (environment `datum-compute-preview`).

- [ ] **Step 1: Pass the env** `ANTHROPIC_API_KEY`, `INTAKE_RUNNER` and `INTAKE_DAILY_EVALUATION_CAP` with `--env` in both deploy workflows, with the same fail-fast "name the empty secret" check used for `IP_HASH_SALT`; keep `INTAKE_RUNNER=actions` as the value until Task 13.
- [ ] **Step 2: Verify** with `bash .github/scripts/preview.sh self-test` and a preview run with `INTAKE_RUNNER=server` on a preview only (previews can run `server` while production stays `actions`, since they use separate databases and `settings` rows).
- [ ] **Step 3: Document** the new env and the one-runner rule in `docs/datum-compute-previews.md` and `CLAUDE.md`.
- [ ] **Step 4: Commit** `ci(intake): wire the model key and runner mode into deploys`.

### Task 13: Cutover (one pull request)

**Files:**
- Delete: `.github/workflows/evaluate-submission.yml`, `approve-submission.yml`, `evaluate-graduation.yml`, `approve-graduation.yml`, `sweep.yml`
- Modify: `deploy-datum.yml` (`INTAKE_RUNNER=server`, drop `INTAKE_DISPATCH_TOKEN`), `preview-datum.yml` (drop `PREVIEW_INTAKE_DISPATCH_TOKEN`), `src/lib/intake/mode.ts` (default `server`), `docs/superpowers/plans/2026-11-25-db-native-intake-cutover-runbook.md`, `CLAUDE.md`

- [ ] **Step 1: Preconditions checked and written in the PR:** parity report approved by the maintainer, no row in `evaluating`/`approving`/`queued` older than 1 hour in production, production key set.
- [ ] **Step 2: Make the change** so flipping the mode and deleting the Actions workflows land together; keep `sync-readme.yml` and the nightly cron.
- [ ] **Step 3: Run** `npm test && python3 -m pytest tests -q && npm run check && npm run lint`.
- [ ] **Step 4: After merge,** submit one test URL on production and confirm `queued -> evaluated` with no workflow run, then approve it in `/awesome` and confirm the cloud appears on the site.
- [ ] **Step 5: Commit** `feat(intake)!: run evaluation and approval in the server, retire the Actions path`.
