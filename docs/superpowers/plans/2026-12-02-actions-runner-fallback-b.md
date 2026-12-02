# Actions-run intake without a required dispatch token (fallback B) Implementation Plan

> **STATUS: PARKED (2026-12-02).** The maintainer skipped the cron runner (too noisy in GitHub Actions) and chose a manual Evaluate button instead; see the revised `2026-12-02-in-server-intake.md`. The finished runner (script, 7 tests, sweep removal) is kept on the local branch `parked/actions-runner`.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Evaluate and approve intake rows from a scheduled GitHub Actions job that works through pending rows itself, so the server no longer needs a repository write token to start work, while the Python code stays the only runner.

**Architecture:** One new script, `scripts/intake_runner.py`, requeues stuck rows and then runs the existing `evaluate_row` / `approve_one` functions over every pending row (no age threshold). A new workflow `intake-runner.yml` runs it every 5 minutes in production and on demand against a preview database. It replaces `sweep.yml`/`sweep.py`. Dispatch from the server stays as an optional accelerator: when `GITHUB_DISPATCH_TOKEN` is set the job starts at once, otherwise the cron picks the row up.

**Tech Stack:** Python 3.15 scripts, pytest, GitHub Actions, the existing `resolve-db` action, TypeScript (dispatch quieting only).

**Spec:** `docs/superpowers/specs/2026-12-02-in-server-intake-design.md` (approach B, selected by the Phase 0 results at the end of that file)

## Global Constraints

- Exactly one runner exists: the Python/Actions path. No runner in the server.
- Every state change stays compare-and-set plus audit row (`transition` / `transition_stmts` in `scripts/lib/intake_repo.py`); a double start of the same row must do the work once.
- The runner never touches a preview from the production schedule: the cron resolves `target: production`; a preview run is manual and passes `target: preview` + `db`, resolved only through `.github/actions/resolve-db` (`scripts/lib/db_target.py::resolve_target`).
- The production database is `alt-cloud`; previews are `alt-clouds-pv-<slug>`.
- Cron cadence 5 minutes, `concurrency: intake-runner` with `cancel-in-progress: false`, job timeout 20 minutes.
- Fail open: the runner logs and exits 0; one bad row never stops the others.
- Cost guard: at most `INTAKE_DAILY_EVALUATION_CAP` (default 200) evaluations started per UTC day, counted from `audit_log` rows with `action='evaluate.start'`; rows over the cap stay `queued`.
- `ANTHROPIC_API_KEY` stays an Actions secret only. `GITHUB_DISPATCH_TOKEN` becomes optional everywhere; `deploy-datum.yml` and `preview-datum.yml` must not fail when it is empty.
- `python3 -m pytest tests -q`, `npm test`, `npm run check && npm run lint` pass at every commit. Note: in this environment run pytest as `rtk proxy python3 -m pytest tests -q` to see the real summary.

## Review Focus

1. A row that is `queued` and picked up by both the cron run and a dispatch-started job at the same time: evaluated once, one model spend (Task 1, CAS).
2. A job killed mid-evaluation: the row is `evaluating` for 30 minutes, is then requeued and evaluated exactly once more (Task 1).
3. Daily cap reached: rows stay `queued`, nothing is spent, the run log says why (Task 1).
4. One poisoned row (a page that crashes the fetcher): the other rows in the same run are still processed and the exit code is 0 (Task 1).
5. A manual run aimed at a preview can never write to the production database and the production cron can never read a preview database (Task 2).
6. The server with no dispatch token: submit and approve still succeed, the row waits for the cron, and nothing logs an error per request (Task 3).

---

### Task 1: The runner script

**Files:**
- Create: `scripts/intake_runner.py`, `tests/test_intake_runner.py`
- Delete: `scripts/sweep.py`, `tests/test_sweep.py`

**Interfaces:**
- Consumes: `evaluate_submission.evaluate_row(db, submission_id, clouds) -> str`, `check_duplicates.load_clouds()`, `evaluate_graduation.evaluate_row(db, gid) -> str`, `approve_submission.approve_one(db, sid, *, today) -> str`, `approve_graduation.approve_one(db, gid) -> str`, `intake_repo.stale_rows(db, table, statuses, older_than_minutes) -> list[int]` (pass `0` for "all"), `intake_repo.transition(...)`, `lib.dispatch.dispatch(event, payload, target) -> bool`.
- Produces: `run_pending(db, *, today: str, daily_cap: int, handlers: Handlers | None = None) -> dict[str, int]` returning counts `{evaluated, duplicate, failed, approved, requeued, skipped_cap}`; `Handlers` is a dataclass of four callables (`evaluate_submission(db, id)`, `evaluate_graduation(db, id)`, `approve_submission(db, id)`, `approve_graduation(db, id)`) so tests inject fakes; `main(argv=None) -> int` (always 0), CLI flags `--target production|preview`, `--db <preview db name>` (resolved by `resolve_target`).

- [ ] **Step 1: Write the failing tests** (`tests/test_intake_runner.py`, same `db` fixture style as the old `tests/test_sweep.py`): `test_processes_every_queued_row_regardless_of_age`; `test_approving_rows_are_approved`; `test_stale_evaluating_is_requeued_then_evaluated` (31 min -> processed, 29 min -> untouched); `test_daily_cap_leaves_rows_queued` (cap 1, three queued rows: one handler call, `skipped_cap == 2`, rows still `queued`, no handler call for them); `test_poisoned_row_does_not_stop_the_run` (handler raises for the first row, the second is still handled, counts show one failure); `test_two_runs_do_the_work_once` (second `run_pending` finds nothing because the first moved the rows); `test_main_exits_zero_on_error` (connect fails -> returns 0).
- [ ] **Step 2: Run to confirm they fail** (`rtk proxy python3 -m pytest tests/test_intake_runner.py -q`): Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `scripts/intake_runner.py`: requeue `evaluating` older than 30 min exactly as `sweep()` did (`actor="runner"`, `action="runner.requeue"`); then for `submissions` and `graduation_requests` evaluate every `queued` id via the matching handler while under the daily cap (count `evaluate.start` audit rows since 00:00 UTC; read `INTAKE_DAILY_EVALUATION_CAP`), then approve every `approving` id; wrap each row in try/except; after any approve with result `approved` call `dispatch("data-changed", {}, target)` once, only when `DATA_ENV == "production"` (same rule as the old approve scripts).
- [ ] **Step 4: Delete `scripts/sweep.py` and `tests/test_sweep.py`** (the runner subsumes them), run the full Python suite: Expected: all pass.
- [ ] **Step 5: Commit** `feat(intake): scheduled runner that works through pending rows itself`.

### Task 2: Workflow

**Files:**
- Create: `.github/workflows/intake-runner.yml`
- Delete: `.github/workflows/sweep.yml`

**Interfaces:**
- Consumes: `scripts/intake_runner.py` CLI from Task 1, `.github/actions/resolve-db`.

- [ ] **Step 1: Write the workflow:** triggers `schedule: "*/5 * * * *"` and `workflow_dispatch` with inputs `target` (choice `production`/`preview`, default `production`) and `db` (string, preview database name); `concurrency: intake-runner`, `permissions: contents: read`, `timeout-minutes: 20`; steps copied from `sweep.yml` (GitHub App token, checkout, Python 3.15) plus `pip install -r requirements.txt`; `resolve-db` with `target: ${{ github.event_name == 'schedule' && 'production' || inputs.target }}` and `db: ${{ inputs.db }}` (the schedule can only ever resolve production); run `python scripts/intake_runner.py` with `ANTHROPIC_API_KEY`, `GITHUB_DISPATCH_TOKEN` (App token), `INTAKE_DAILY_EVALUATION_CAP` from `vars` and `DATA_ENV` taken from the `resolve-db` output.
- [ ] **Step 2: Add a guard test** in `tests/test_workflows.py` (create it if absent): the workflow file has no `repository_dispatch` trigger, the `schedule` branch cannot select `preview`, and `sweep.yml` no longer exists.
- [ ] **Step 3: Run** the Python suite and `actionlint` if installed. Expected: pass.
- [ ] **Step 4: Verify on a preview** after the branch is on `main` or via `gh workflow run intake-runner.yml --ref <branch> -f target=preview -f db=alt-clouds-pv-<slug>`: submit a URL on that preview, run the workflow, confirm the row goes `queued -> evaluated` with no dispatch token set.
- [ ] **Step 5: Commit** `ci(intake): intake-runner replaces sweep, cron every 5 minutes`.

### Task 3: Make the dispatch token optional

**Files:**
- Modify: `src/lib/intake/dispatch.ts`, `src/lib/intake/dispatch.test.ts`, `src/lib/admin/submissions.ts`, `src/lib/admin/graduations.ts`, `src/lib/admin/redispatch.ts`, `.github/workflows/deploy-datum.yml`, `.github/workflows/preview-datum.yml`

**Interfaces:**
- Consumes/Produces: `dispatch(eventType, payload): Promise<boolean>` keeps its signature; with no token it returns `false` without logging an error per call (one `console.warn` per process start).

- [ ] **Step 1: Failing tests:** `dispatch()` with `GITHUB_DISPATCH_TOKEN` unset makes no `fetch` call, returns `false`, and calls `console.error` zero times; admin `approve` and `reevaluate` still return `ok` with `dispatched: false`.
- [ ] **Step 2: Run to confirm failure** (`npx vitest run src/lib/intake/dispatch.test.ts`): Expected: FAIL (the current code logs an error).
- [ ] **Step 3: Implement** the quiet no-token path; the admin messages say the row will be picked up within 5 minutes (production) instead of reporting a failed dispatch; remove the "token is empty" fail-fast checks from both deploy workflows and pass `GITHUB_DISPATCH_TOKEN` to the workload only when the secret is non-empty.
- [ ] **Step 4: Run** `npm test && npm run check && npm run lint` and `bash .github/scripts/preview.sh self-test`. Expected: pass.
- [ ] **Step 5: Commit** `feat(intake): dispatch token is optional, the runner cron is the fallback`.

### Task 4: Docs and secrets

**Files:**
- Modify: `CLAUDE.md`, `docs/superpowers/plans/2026-11-25-db-native-intake-cutover-runbook.md`, `docs/datum-compute-previews.md`

- [ ] **Step 1:** In CLAUDE.md replace the sweep description with the runner (cron 5 minutes, dispatch as optional accelerator, preview run by hand with `-f target=preview -f db=...`); in the runbook move `INTAKE_DISPATCH_TOKEN` and `PREVIEW_INTAKE_DISPATCH_TOKEN` from required to optional and add `INTAKE_DAILY_EVALUATION_CAP`; in the previews doc state that a preview evaluates only with the manual run (or with the optional token).
- [ ] **Step 2: Run** `npm run format:check`. Expected: pass.
- [ ] **Step 3: Commit** `docs(intake): runner cron and optional dispatch token`.
