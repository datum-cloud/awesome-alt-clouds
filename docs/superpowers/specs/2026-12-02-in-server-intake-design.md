# In-server intake: evaluate and approve without GitHub Actions

Status: draft for approval (2026-12-02). Builds on
`2026-11-25-db-native-intake-design.md`; where they disagree, this document wins.

## Intent and why

Today a submission is evaluated by a GitHub Actions job (`evaluate-submission.yml`
-> `scripts/evaluate_submission.py`) and an approval is applied by another
(`approve-submission.yml` -> `scripts/approve_submission.py`). The server reaches those
jobs with `repository_dispatch`, which needs a repository **write** token held by an
internet-facing server (`INTAKE_DISPATCH_TOKEN`, `PREVIEW_INTAKE_DISPATCH_TOKEN`). Setting
that up needs org admin, an org approval of the fine-grained token and a second token for
previews, and a preview cannot show the full flow until the workflows are on `main`.

The maintainer's reason for moving the work: asking other people for access and approvals
makes the process long. So: **evaluation keeps running automatically, with no click, but
inside the server; approval stays a manual click in `/awesome` and also runs inside the
server.** No Actions job and no dispatch token is needed for the intake path.

## Goals

1. A submission (and a graduation request) is evaluated automatically right after it is
   accepted, by the server, with the same result as today: score, 3 criteria,
   `report_md`, `suggested{name,description,category,tags}`, duplicate detection,
   `queued -> evaluating -> evaluated | duplicate | failed`.
2. Approve (and graduation approve) completes in the admin request: the strict-CAS
   transition, the cloud, its tags and the DRAFT profile in one atomic batch, as today.
3. No `GITHUB_DISPATCH_TOKEN`, no `repository_dispatch` for evaluate/approve. The full flow
   works on a preview without any workflow on `main`.
4. A stuck row recovers by itself (the in-server equivalent of `sweep.yml` and the
   Re-dispatch button).
5. Rollout can fall back to the Actions path with a switch, until parity is proven.

## Non-goals

- The README and WATCHLIST mirror keeps being rendered and committed by Actions
  (`sync-readme.yml`, GitHub App token). Without a dispatch token it runs on the nightly
  cron only, so a new cloud appears in `README.md` up to about a day after approval (the site
  and `/clouds.json` are live at once). *My call, to confirm.*
- No change to the state machine, the audit log, the admin pages' look, the rate limits or
  the public routes.
- The Python scripts that other workflows still use stay: `audit_emerging_badges.py`
  (`evaluate_service`) and `backfill_profiles.py` (`generate_cloud_profile`). Deleting them
  is a later, separate change.
- Qwen as an alternative LLM provider is not ported. *My call: it is an env switch that
  production does not use; confirm.*

## Anti-goals (a failure even if it works)

- Evaluating a URL must never let a submitter reach internal addresses (SSRF), exhaust the
  server, or run up the model bill.
- A preview must never touch production data (`db-guard` stays).
- The Anthropic key must never appear in a response, a log line or the audit log.
- A bad or injected model answer must never write unsanitised text into a README bullet.

## Constraints

- Datum instances are IPv6-only (datum.net blog "How a 503 Became an IPv6 Crash Course"): names of IPv4-only sites work through DNS64/NAT64 (they resolve into `64:ff9b::/96`), literal IPv4 addresses and forced-IPv4 sockets do not, and egress leaves from one shared IPv4 per location. The SSRF check must therefore judge `64:ff9b::/96` addresses by the IPv4 they embed. The article does not cover connecting to a chosen IP with the original Host/SNI, so DNS pinning is still verified in phase 0.
- The server is one Datum Compute unikernel (Bun, `compute/server.js`, Astro SSR handler
  bundled by `compute/bundle.js`), `--min 1`, and it can restart at any time. No
  durable queue exists except the database.
- State changes are compare-and-set plus an `audit_log` row in one batch
  (`src/lib/intake/repo.ts`, `status.ts`); keep that and the TS/Python mirror tests.
- README-safe text, URL safety, domains and slugify have shared fixtures asserted from
  Python and TS (`tests/fixtures/intake/`); extend them, do not fork the rules.
- The heuristic checks in `evaluate_submission.py` use BeautifulSoup; TS needs an HTML
  parser.
- Prompts and criteria must stay equivalent to the Python ones (port, do not redesign).

## Approaches considered

| | Where it runs | Trade-offs |
|---|---|---|
| **A. In-server worker (chosen)** | A worker inside the server process claims `queued` rows and evaluates them; approve runs in the request | No token, works on previews, one language. Needs ~2,500 lines ported, puts the model key and outbound URL fetching on the public server, runs long calls on an instance that can restart |
| B. Python kept, cron-triggered | A scheduled Action polls the DB | Small change, key stays in Actions. Minutes of delay, cron runs only from `main` so previews cannot be tested end to end |
| C. Hybrid (TS evaluate, Python approve) | Two systems | Carries both costs; rejected |

The maintainer chose A (2026-12-02), to shorten the process.

## Design

### Runner
- `src/lib/intake/runner.ts`: started once at server boot (from `compute/server.js`, after
  the DB guard passes). It does two things: an immediate **kick** after `POST
  /api/submissions` and `POST /api/graduation-requests` return their 201 (the request
  never waits for it), and a **poll loop** (every 30 s) that claims `queued` rows.
- Claiming = the existing CAS `queued -> evaluating` with an audit row. Two instances or
  two ticks cannot take the same row. Concurrency cap per process: 2 evaluations at once
  (a builder value).
- Replicas (my call): the deploy sets `--min 1` per location and no explicit maximum, so
  the design does not assume exactly one instance. Recovery is therefore time-based and
  safe with several instances; the daily cost cap is counted in the database (a count of
  evaluations started today), never in memory. Rows stay `queued` when the cap is reached
  and the admin sees the reason. Admin **Re-evaluate** and watchlist **Promote** also kick
  the runner.
- Recovery in the same loop: `evaluating` older than 30 min -> `queued`; `approving`
  needs no recovery because approve is synchronous (below). The Re-dispatch button and
  `src/lib/admin/redispatch.ts` become "Re-run" and only do the CAS back to `queued`.
- Each evaluation has an overall deadline (builder value, around 3 minutes); on timeout
  or error the row becomes `failed` with `last_error` (truncated, no secrets), exactly as
  `evaluate_row` does.

### Evaluation (port of `evaluate_submission.py`)
- `src/lib/intake/evaluate/`: `fetch.ts` (3-stage cascade: Jina Reader -> direct fetch ->
  Claude web_search), `heuristics.ts` (pricing, self-service, SLA/status checks),
  `llm.ts` (Claude call, prompts ported verbatim), `classify.ts`
  (`normalize_classification`, tag rules, taxonomy from `src/lib/taxonomy.ts`),
  `report.ts` (`report_md`), `index.ts` (`evaluateRow`).
- The model is the same (`claude-haiku-4-5-20251001`) unless the maintainer says otherwise;
  the SDK is `@anthropic-ai/sdk`, or plain `fetch` to the Messages API if the bundle size
  matters (builder's call).
- SSRF: a TS `safeFetch` equal to `assert_public_url` + `safe_get`: public IPs only,
  each redirect re-checked, at most 5 hops, size and time caps. The builder must say how
  it pins the resolved address (DNS rebinding) on Bun, or document the residual risk.
- Duplicate detection reuses the existing TS `duplicates.ts` checks.
- Results are written through the same repository functions and CAS as today.

### Approval (port of `approve_submission.py`)
- `POST /api/awesome/submissions/<id>` (approve) runs the whole job in the request: the
  strict-CAS `evaluated -> approving` is no longer a hand-off state that waits for a job.
  The request validates the merged values (README-safe text, URL), then ONE batch:
  `approving -> approved` first (strict), `insert cloud + tags`, the DRAFT profile
  (`overwrite=false`), watchlist removal, `cloud_id` back-link. A lost CAS rolls back
  everything. `approving` stays in the machine for the instant the request is in flight,
  and a row left `approving` by a crashed request returns to `evaluated` (same recovery
  tick).
- Profile generation (`generate_cloud_profile.build_profile`, Claude) runs inside the
  request with a short timeout; if it fails or times out the cloud is still created
  without a profile (as `build_profile` returning `None` does today) and
  `backfill_profiles.py` can fill it later.
- Failure and slowness (my call): a validation or write failure returns the row to
  `evaluated` with `last_error` (as `_fail` does) and the route answers with the error
  message, which the existing admin flash message shows (no new page). A profile timeout is
  not a failure: the cloud is created without a profile, and the response says so, so the
  admin can fill it later with `scripts/profile_admin.py`/`backfill_profiles.py`. The
  profile budget is set from the timeout measured in phase 0, leaving margin.
- Graduation approve follows the same pattern (`approve_graduation.py`).
- After approve the server does not dispatch `data-changed`. The nightly `sync-readme`
  picks it up. If a token is configured (optional `GITHUB_DISPATCH_TOKEN`) the existing
  best-effort `data-changed` dispatch still fires. *My call.*

### Secrets and config
- New server env: `ANTHROPIC_API_KEY` (production and preview, separate keys; a preview
  key with a spend limit). Wired in `deploy-datum.yml` and `preview-datum.yml` with the same
  fail-fast "name the empty one" check.
- Removed as required: `INTAKE_DISPATCH_TOKEN`, `PREVIEW_INTAKE_DISPATCH_TOKEN`.
- **Exactly one runner is live at any time** (maintainer's rule). New switch
  `INTAKE_RUNNER=server|actions` (default `actions` until cutover, then `server`):
  `server` starts the runner and never dispatches; `actions` keeps today's behaviour and
  does not start the runner. Enforcement, so the rule does not rest on remembering:
  (1) the cutover change flips the default AND deletes `evaluate-*.yml`, `approve-*.yml`
  and `sweep.yml` in one pull request, so no cron or dispatch can start the Python path
  again; (2) until then, the Python jobs exit without work when the server reports
  `server` mode (a `settings` row written at server boot), and the server refuses to start
  the runner when it reads `actions`. The shadow run in the parity check runs on a COPY of
  the data on a preview, never on the live rows, so it is not a second live runner.
  The CAS would make a double claim harmless, but this also avoids paying the model twice.
- Cost guard: the existing 5 batches/client/hour and <=10 URLs stay; add a global daily cap
  on evaluations (builder value, configurable) so a flood cannot run up the bill.

### What gets removed (after parity)
`evaluate-submission.yml`, `approve-submission.yml`, `evaluate-graduation.yml`,
`approve-graduation.yml`, `sweep.yml`, the evaluate/approve use of
`.github/actions/resolve-db`, and the evaluate/approve dispatch calls in
`src/lib/admin/*`. `sync-readme.yml` and the preview workflows stay.

### Phasing (each phase mergeable and behind `INTAKE_RUNNER=actions`)
0. **Feasibility spike on a preview, before any port** (throwaway, no product code kept).
   Nothing in the repo proves the unikernel can do what approach A needs: Datum networks
   are IPv6 only (`compute/server.js`, `docs/datum-compute.md`) and today the server only
   calls Turso, Turnstile and (optionally) GitHub. The spike checks, from a running
   preview: (a) outbound `fetch` to an IPv4-only site, a dual-stack site, Jina Reader and
   the Anthropic API; (b) that DNS resolution is available and whether a connection can be
   pinned to a resolved address (for SSRF/DNS rebinding); (c) that a `setInterval` and an
   evaluation of about 3 minutes keep running after the response is sent, and survive idle
   periods; (d) the request timeout in front of `/api/awesome/*` (for in-request approve).
   If (a) or (c) fails, approach A does not work and the plan falls back to approach B
   (cron-triggered Python, with no dispatch token); if only (b) fails, A proceeds with the
   residual DNS-rebinding risk written down and the fetch limited to ports 80/443, and
   the maintainer is told. *Fallback is my call, to confirm.*
1. TS evaluator core: fetcher, heuristics, LLM call, classification, golden tests against
   outputs recorded from the Python code on a fixed set of pages.
2. Runner + submission flow end to end on a preview.
3. In-request approve for submissions.
4. Graduation (evaluate + approve) on the same machinery.
5. Cutover: flip the default, remove workflows and tokens, update CLAUDE.md, the cutover
   runbook and `docs/datum-compute-previews.md`.

### Tests
Vitest with the model and `fetch` mocked: heuristics golden fixtures, SSRF cases (private
IPs, redirects to private hosts, DNS names resolving to private IPs), runner claiming and
recovery (including two claimants), approve atomicity (lost CAS writes nothing), timeout
and failure paths, prompt-injection answers rejected by README-safe validation. Existing
Python tests for the scripts that remain keep running.

### Parity (what "proven" means before phase 5)
Two checks, both required. (1) **Port correctness:** recorded model answers (captured once
from the Python code for a fixed set of pages) are replayed through the TS code and must
give identical criteria, score, category, tags and `report_md`. This tests heuristics,
classification and report rendering, not the prompts. (2) **Behaviour on real inputs:** a
shadow run on the preview: the same N submissions (about 20, a mix of known good, 1/3,
duplicates and unreachable) go through the TS runner and the Python job against a copy of
the data, and a side-by-side report lists every difference in score or category. The
maintainer reviews that report and decides; small tag differences are acceptable, a
different include/exclude outcome is not. *My proposal, to confirm.*

## Left to the builder
HTML parser choice (and its bundle size), SDK vs plain `fetch`, concurrency, poll and
deadline values, how DNS pinning is done on Bun, the exact daily cap, and the file layout
under `src/lib/intake/evaluate/`.

## Decisions recorded (2026-12-02)
The maintainer chose approach A, asked that only one runner is ever live (above), and left
the remaining calls to the author. Those calls, all open to correction:
1. README/WATCHLIST may lag up to ~1 day after an approve (nightly sync only).
2. The Qwen provider is dropped.
3. A dispatch token is optional and only speeds up `data-changed`.
4. If the phase 0 spike shows the server cannot fetch IPv4-only sites or keep working
   after the response, the plan falls back to approach B (cron-triggered Python, no
   dispatch token), again with exactly one runner live.
5. Parity needs both checks, with the shadow run kept small (about 10 submissions); the
   maintainer reads the side-by-side report. Existing catalogue entries are NOT
   re-evaluated or changed by any of this.

## Phase 0 results (2026-12-02, preview on Datum Compute, Bun runtime)

Verdict: **fallback-B** (approach A does not work). Measured on a preview of the spike branch:

- (a) Outbound fetch: PASS. IPv4-only host (`ipv4.google.com`, 200 in 81 ms via DNS64/NAT64), IPv6-only host, dual-stack host, Jina Reader, the Anthropic API (existing key, 200) and Turso all answered.
- (b) Pinning: a connection to a resolved IPv4 literal fails with `ENETUNREACH` (IPv4 literals do not work on Datum). Pinning through the AAAA address or a `64:ff9b::<ipv4>` literal was not measured because of (c).
- (c) Background work: **FAIL.** After 303 s of uptime a 30 s `setInterval` had fired 0 times, and a 180 s job logging every 10 s logged a single line at +243 s, exactly when the next request arrived. Timers do not run while the instance is idle; it is suspended between requests. A runner or poll loop inside the server therefore cannot be relied on, and evaluation started after a response may be frozen mid-flight.
- (d) Front-proxy request timeout: not measured (moot for the fallback).

Consequence: the plan `2026-12-02-in-server-intake.md` is stopped after Task 0 and replaced by a plan for approach B (a scheduled Python job that reads `queued` and `approving` rows from the database; no dispatch token; exactly one runner live). The NAT64 finding (judge `64:ff9b::/96` by the embedded IPv4) still applies to any server-side URL check.

## Decision 2 (2026-12-02): evaluation by an Evaluate button

After Phase 0 the maintainer ruled out both an in-server runner (idle timers freeze) and a
scheduled Actions runner (too noisy). **For now evaluation is manual:** a maintainer presses
**Evaluate** on a row in `/awesome` (and "Evaluate all queued", at most 3 rows per click), and
the evaluation runs inside that request, where the instance is awake. This supersedes the
"Runner" part of the Design section; everything else stands (TS port of the evaluation,
approve inside the request, one live path via `INTAKE_RUNNER`, ANTHROPIC key on the server,
README sync by the nightly Action, optional dispatch token for `data-changed` only).

- New submissions sit in `queued` until someone presses Evaluate. The status page tells the
  submitter that review is manual.
- Recovery: an `evaluating` row older than 10 minutes (its request died or was cut) can be
  evaluated again (CAS back to `queued`).
- The per-request deadline comes from the measured proxy request timeout (plan Task 0b):
  `min(170 s, timeout - 20 s)`. If even 60 s is cut, the manual button cannot work in one
  request and the options go back to the maintainer.
- The daily evaluation cap stays; a refused click shows the reason.
- Automatic evaluation can return later (for example when Datum offers a way to keep an
  instance running, or with a scheduled job) without changing the evaluator itself.
