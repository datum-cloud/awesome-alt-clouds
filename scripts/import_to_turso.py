#!/usr/bin/env python3
"""Importer: clouds (the live clouds.json), MDX profiles, the watchlist (the live watchlist.json) and GitHub submission
issues -> the Turso (libSQL) database. Used to seed a local database; `--readme PATH` still
imports the legacy list-format README.

Usage:
  python scripts/import_to_turso.py [--skip-submissions] [--dry-run] [--clouds-json SRC | --readme PATH]
  python scripts/import_to_turso.py --open-issues-only [--dry-run] [--notify-issues]

`--open-issues-only` is the phase-2 cutover step: it skips everything above and turns each
OPEN `submission` issue into a submission batch (source `issue-import`, one row per URL,
`queued`, or `evaluated` when the evaluation bot already commented). It is idempotent (keyed
on issue number + normalized URL) and never touches GitHub unless `--notify-issues` is also
given, which comments the status-page URL and closes the issue with `migrated-to-db`.

The database comes from $TURSO_DATABASE_URL / $TURSO_AUTH_TOKEN (see
scripts/lib/db.py). `--dry-run` imports into a throwaway in-memory database and
prints the counts, so the real data can be checked without touching anything
(it ignores $DATA_ENV / $TURSO_DATABASE_URL entirely).

With `--readme`, dateAdded is rebuilt from the README's git history. When git is missing, the
clone is shallow, or more than 5% of entries end up without a date, a loud
warning goes to stderr; `--require-dates` turns that into a failure (exit 1,
nothing written). Run the production import from a full clone with it.
Submissions need a GitHub token (`--token`, or $GH_TOKEN / $GITHUB_TOKEN).

Every step is an upsert, so re-running is safe and picks up changed rows.
Problems are collected and reported together (one ValueError per step) rather
than stopping at the first bad row.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from lib.clouds_repo import from_entry, get_cloud, insert_cloud, update_cloud  # noqa: E402
from lib.db import Db, DbError, SqliteDb, apply_migrations, connect  # noqa: E402
from lib.entry_format import ENTRY_RE, Entry, parse_entry  # noqa: E402
from lib.profiles_repo import (  # noqa: E402
    parse_profile_md,
    profile_from_frontmatter,
    upsert_profile,
)
from lib.readme_text import clean_text, clean_url  # noqa: E402
from lib.submissions_repo import SubmissionRow, record_evaluation  # noqa: E402
from lib.taxonomy import CATEGORIES  # noqa: E402
from lib.watchlist_repo import WatchlistRow, upsert_watchlist  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS_DIR = ROOT / "db" / "migrations"
DEFAULT_REPO = "datum-cloud/awesome-alt-clouds"
DEFAULT_CLOUDS_URL = "https://www.alt-cloud.org/clouds.json"
DEFAULT_WATCHLIST_URL = "https://www.alt-cloud.org/watchlist.json"
GITHUB_API = "https://api.github.com"
PER_PAGE = 100
MAX_UNDATED = 0.05


def parse_evaluation(comments):
    for comment in comments:
        body = comment.get("body", "")
        if "Evaluation Results" not in body:
            continue

        name_m = re.search(r"###\s+(.+)", body)
        url_m = re.search(r"\*\*URL:\*\*\s*(https?://[^\s\n]+)", body)
        score_m = re.search(r"\*\*Score:\*\*\s*(\d)/3", body)
        cat_m = re.search(r"\*\*Category:\*\*\s*(.+)", body)

        failed = []
        for line in body.split("\n"):
            if ":x:" not in line and "❌" not in line:
                continue
            parts = [p.strip() for p in line.split("|") if p.strip()]
            if len(parts) >= 2 and (":x:" in parts[1] or "❌" in parts[1]):
                criteria_name = parts[0]
                if criteria_name and criteria_name.lower() != "status":
                    failed.append(criteria_name)

        return {
            "name": name_m.group(1).strip() if name_m else None,
            "url": url_m.group(1).strip() if url_m else None,
            "score": score_m.group(1) if score_m else "?",
            "category": cat_m.group(1).strip() if cat_m else "To be determined",
            "failed": failed,
        }
    return {}


def _raise_all(what: str, problems: list[str]) -> None:
    if problems:
        raise ValueError(f"{len(problems)} {what}:\n  " + "\n  ".join(problems))


# ---------------------------------------------------------------------------
# README / WATCHLIST.md parsers (moved here from the retired parse_readme_to_json.py
# and generate_watchlist_json.py, which produced the static clouds.json/watchlist.json)
# ---------------------------------------------------------------------------


def _build_date_added_map(readme_path: str) -> dict[str, str]:
    """Return a mapping of URL -> ISO date string of first git commit that added it.

    Walks the full git log for readme_path in reverse (oldest-first) order,
    scanning diff additions (+lines) for entry URLs.  The first time a URL
    appears in an addition line is recorded as its dateAdded.
    """
    try:
        result = subprocess.run(
            [
                "git",
                "log",
                "--reverse",  # oldest → newest
                "--pretty=format:COMMIT_DATE:%ad",
                "--date=short",  # YYYY-MM-DD
                "-p",  # include patch
                "--",
                os.path.abspath(readme_path),
            ],
            capture_output=True,
            text=True,
            cwd=os.path.dirname(os.path.abspath(readme_path)),
        )
    except FileNotFoundError:
        # git not available (e.g. running outside a repo)
        return {}

    if result.returncode != 0 or not result.stdout:
        return {}

    date_map: dict[str, str] = {}
    current_date: str | None = None

    for line in result.stdout.splitlines():
        if line.startswith("COMMIT_DATE:"):
            current_date = line[len("COMMIT_DATE:") :]
            continue
        # Only look at added lines in the diff
        if not line.startswith("+") or line.startswith("+++"):
            continue
        m = ENTRY_RE.match(line)
        if not m:
            continue
        url = m.group("url")
        if url not in date_map and current_date:
            date_map[url] = current_date

    return date_map


def parse_readme(readme_path):
    """Parse README.md and extract all cloud services."""

    with open(readme_path, encoding="utf-8") as f:
        content = f.read()

    date_map = _build_date_added_map(readme_path)

    # url → entry dict (for deduplication)
    seen = {}
    order = []  # preserve first-seen order

    skip_sections = {"Contents", "Criteria", "Contributing", "License"}
    current_category = None

    for line in content.split("\n"):
        # Track current category section
        if line.startswith("## "):
            name = line.replace("## ", "").strip()
            current_category = None if name in skip_sections else name
            continue

        # Parse service entries: * 🟢 [Name](url) - Description <!-- tags: a, b -->
        parsed = parse_entry(line)
        if not parsed or not current_category:
            continue

        url = parsed.url
        score = parsed.score

        if url in seen:
            # Same entry listed under a second section — merge the category
            if current_category not in seen[url]["categories"]:
                seen[url]["categories"].append(current_category)
            merged = list(dict.fromkeys([*seen[url].get("tags", []), *parsed.tags]))
            if merged:
                seen[url]["tags"] = merged
        else:
            entry = {
                "name": parsed.name,
                "url": url,
                "description": parsed.description,
                "score": score,
                "categories": [current_category],
            }
            if parsed.unverified:
                entry["unverified"] = True
            if parsed.tags:
                entry["tags"] = list(parsed.tags)
            if url in date_map:
                entry["dateAdded"] = date_map[url]
            seen[url] = entry
            order.append(url)

    return [seen[url] for url in order]


def parse_watchlist(content: str) -> list[dict]:
    entries = []
    in_table = False

    for line in content.splitlines():
        line = line.strip()

        if line.startswith("| Name |"):
            in_table = True
            continue

        if not in_table:
            continue

        if not line.startswith("|"):
            in_table = False
            continue

        # Skip separator rows
        if re.match(r"^\|[-| ]+\|$", line):
            continue

        parts = [p.strip() for p in line.split("|")]
        parts = [p for p in parts if p]

        if len(parts) < 7:
            continue

        if parts[0].lower() == "name":
            continue

        entries.append(
            {
                "name": parts[0],
                "url": parts[1],
                "category": parts[2],
                "dateAdded": parts[3],
                "reasonNotQualifying": parts[4],
                "criteriaNeed": parts[5],
                "lastReviewed": parts[6],
            }
        )

    return entries


# ---------------------------------------------------------------------------
# Clouds
# ---------------------------------------------------------------------------


def _memory_db() -> Db:
    """A throwaway in-memory database. Built directly (not via `connect()`), so the
    $DATA_ENV guard never sees it: `--dry-run` and the validation pass work even
    with DATA_ENV=production exported, and can never reach Turso."""
    return SqliteDb(":memory:")


def _scratch_db() -> Db:
    db = _memory_db()
    apply_migrations(db, MIGRATIONS_DIR)
    return db


def _is_shallow_clone(readme_path: str) -> bool:
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--is-shallow-repository"],
            capture_output=True,
            text=True,
            cwd=os.path.dirname(os.path.abspath(readme_path)),
        )
    except FileNotFoundError:
        return False
    return result.returncode == 0 and result.stdout.strip() == "true"


def date_warnings(readme_path: str, entries: list[dict]) -> list[str]:
    """Reasons the rebuilt dateAdded values cannot be trusted (empty when fine)."""
    warnings = []
    if shutil.which("git") is None:
        warnings.append("git is not installed: dateAdded cannot be rebuilt from history")
    elif _is_shallow_clone(readme_path):
        warnings.append(
            "the repository is a shallow clone: dateAdded would come from the wrong "
            "(truncated) history; use a full clone (fetch-depth: 0)"
        )
    undated = sum(1 for e in entries if not e.get("dateAdded"))
    if entries and undated / len(entries) > MAX_UNDATED:
        warnings.append(
            f"{undated} of {len(entries)} entries have no dateAdded "
            f"(more than {MAX_UNDATED:.0%}; is {readme_path} inside a full git clone?)"
        )
    return warnings


def import_clouds(db: Db, readme_path: Path, require_dates: bool = False) -> int:
    """Upsert every README entry by url; returns the number of entries.

    Prints a loud stderr warning when dateAdded looks unreliable (see
    `date_warnings`); with `require_dates` that raises ValueError before any write.

    Raises ValueError listing every entry that is not in exactly one category
    or fails validation. Entries are
    pre-validated (fields, slug validity, duplicates within the README) before any
    write; conflicts with rows already in the database can still surface mid-write.
    """
    entries = parse_readme(str(readme_path))

    warnings = date_warnings(str(readme_path), entries)
    for warning in warnings:
        print(f"WARNING (dateAdded): {warning}", file=sys.stderr)
    if require_dates:
        _raise_all("dateAdded problems (--require-dates)", warnings)

    return import_cloud_entries(db, entries)


def load_json_array(source: str) -> list[dict]:
    """Entries from a clouds.json / watchlist.json document: a file path or an http(s) URL."""
    if re.match(r"^https?://", source):
        resp = requests.get(source, timeout=30)
        resp.raise_for_status()
        data = resp.json()
    else:
        data = json.loads(Path(source).read_text(encoding="utf-8"))
    if not isinstance(data, list) or not all(isinstance(e, dict) for e in data):
        raise ValueError(f"{source}: expected a JSON array of objects")
    return data


def import_cloud_entries(db: Db, entries: list[dict]) -> int:
    """Upsert parsed cloud entries (README or clouds.json shape) by url; returns the count."""
    multi = [
        f"{e['name']} ({', '.join(e['categories'])})" for e in entries if len(e["categories"]) != 1
    ]
    _raise_all("entries not in exactly one category", multi)

    rows = [
        from_entry(
            Entry(
                e["name"],
                e["url"],
                e["description"],
                e["score"],
                bool(e.get("unverified")),
                tuple(e.get("tags") or ()),
            ),
            e["categories"][0],
            e.get("dateAdded"),
        )
        for e in entries
    ]

    # Validate everything (fields, slug, duplicate slug/url) on a scratch DB first.
    scratch = _scratch_db()
    problems = []
    for row in rows:
        try:
            insert_cloud(scratch, row)
        except ValueError as exc:
            problems.append(f"{row.name} <{row.url}>: {exc}")
    _raise_all("invalid README entries", problems)

    for row in rows:
        try:
            existing = get_cloud(db, url=row.url)
            if existing:
                row.id = existing.id
                update_cloud(db, row)
            else:
                insert_cloud(db, row)
        except ValueError as exc:  # e.g. slug collides with a different existing cloud
            problems.append(f"{row.name} <{row.url}>: {exc}")
    _raise_all("README entries failed to import", problems)
    return len(rows)


# ---------------------------------------------------------------------------
# Profiles
# ---------------------------------------------------------------------------


def import_profiles(db: Db, profiles_dir: Path) -> int:
    """Upsert (overwriting) every `<slug>.mdx` profile; returns the number written.

    A profile whose slug matches no cloud is an orphan: all are listed in one
    ValueError, and nothing is written (same rule as `loadProfiles()`).
    """
    rows = []
    problems = []
    for path in sorted(Path(profiles_dir).glob("*.mdx")):
        slug = path.stem
        cloud = get_cloud(db, slug=slug)
        if cloud is None:
            problems.append(f"{path.name}: no cloud with slug {slug!r} (orphan profile)")
            continue
        try:
            frontmatter, body = parse_profile_md(path.read_text(encoding="utf-8"))
            rows.append((path.name, profile_from_frontmatter(cloud.id, frontmatter, body)))
        except (ValueError, TypeError) as exc:
            problems.append(f"{path.name}: {exc}")
    _raise_all("invalid profiles", problems)

    for name, row in rows:
        try:
            upsert_profile(db, row, overwrite=True)
        except ValueError as exc:
            problems.append(f"{name}: {exc}")
    _raise_all("profiles failed to import", problems)
    return len(rows)


# ---------------------------------------------------------------------------
# Watchlist
# ---------------------------------------------------------------------------


def import_watchlist(db: Db, path: Path) -> int:
    """Legacy: import a WATCHLIST.md table."""
    return import_watchlist_entries(db, parse_watchlist(Path(path).read_text(encoding="utf-8")))


def import_watchlist_entries(db: Db, entries: list[dict]) -> int:
    """Upsert watchlist entries (WATCHLIST.md or watchlist.json shape); returns the count."""
    for e in entries:
        upsert_watchlist(
            db,
            WatchlistRow(
                name=e["name"],
                url=e["url"],
                category=e["category"],
                date_added=e["dateAdded"],
                reason_not_qualifying=e["reasonNotQualifying"],
                criteria_need=e["criteriaNeed"],
                last_reviewed=e["lastReviewed"],
            ),
        )
    return len(entries)


# ---------------------------------------------------------------------------
# Submissions (GitHub issues)
# ---------------------------------------------------------------------------


def _github_get(path: str, token: str, params: dict | None = None) -> list[dict]:
    """GET every page of a GitHub list endpoint."""
    headers = {"Authorization": f"token {token}", "Accept": "application/vnd.github+json"}
    out: list[dict] = []
    page = 1
    while True:
        resp = requests.get(
            f"{GITHUB_API}{path}",
            headers=headers,
            params={**(params or {}), "per_page": PER_PAGE, "page": page},
            timeout=30,
        )
        resp.raise_for_status()
        batch = resp.json()
        out.extend(batch)
        if len(batch) < PER_PAGE:
            return out
        page += 1


def _criteria_from_failed(failed: list[str]) -> dict:
    """Map the failed criterion names to {pricing, self_service, sla}: True = met."""
    criteria = {"pricing": True, "self_service": True, "sla": True}
    for name in failed:
        low = name.lower()
        if "pric" in low:
            criteria["pricing"] = False
        elif "self" in low:
            criteria["self_service"] = False
        elif any(k in low for k in ("sla", "status", "production")):
            criteria["sla"] = False
    return criteria


def _evaluations_in(body: str) -> list[dict]:
    """Parse every service in a bot comment (a multi-URL comment has one `---`-separated
    section per URL). Returns parse_evaluation() dicts that have a URL."""
    results = []
    for section in body.split("\n---\n"):
        if "**URL:**" not in section:
            continue
        parsed = parse_evaluation([{"body": f"Evaluation Results\n{section}"}])
        if parsed.get("url"):
            results.append(parsed)
    return results


def _norm_url(url: str) -> str:
    return url.strip().lower().rstrip("/")


def _decision(issue: dict, url: str, cloud_ids: dict, watchlisted: set) -> tuple[str, int | None]:
    labels = {lbl["name"] for lbl in issue.get("labels", [])}
    key = _norm_url(url)
    if "duplicate" in labels:  # a duplicate of a listed provider is not an approval
        return "duplicate", None
    if key in cloud_ids:
        return "approved", cloud_ids[key]
    if key in watchlisted:
        return "watchlisted", None
    if issue.get("state") == "closed" and "rejected" in labels:
        return "rejected", None
    return "pending", None


def import_submissions(db: Db, repo: str, token: str) -> int:
    """Record the latest bot evaluation of every URL in every `submission` issue."""
    cloud_ids = {_norm_url(r["url"]): r["id"] for r in db.execute("SELECT id, url FROM clouds")}
    watchlisted = {_norm_url(r["url"]) for r in db.execute("SELECT url FROM watchlist")}

    count = 0
    issues = _github_get(f"/repos/{repo}/issues", token, {"labels": "submission", "state": "all"})
    for issue in issues:
        if "pull_request" in issue:
            continue
        latest: dict[str, tuple[dict, str, str]] = {}  # normalized url -> (parsed, at, body)
        for comment in _github_get(f"/repos/{repo}/issues/{issue['number']}/comments", token):
            body = comment.get("body") or ""
            if (comment.get("user") or {}).get("type") != "Bot":
                continue  # only the evaluation bot's comments count
            if "Evaluation Results" not in body:
                continue
            for parsed in _evaluations_in(body):
                latest[_norm_url(parsed["url"])] = (parsed, comment["created_at"], body)

        for parsed, created_at, body in latest.values():
            decision, cloud_id = _decision(issue, parsed["url"], cloud_ids, watchlisted)
            score = parsed["score"]
            record_evaluation(
                db,
                SubmissionRow(
                    issue_number=issue["number"],
                    url=parsed["url"],
                    evaluated_at=created_at,
                    name=parsed["name"],
                    score=int(score) if score.isdigit() else None,
                    criteria=_criteria_from_failed(parsed["failed"]),
                    category=parsed["category"],
                    decision=decision,
                    report_md=body,
                    decided_at=issue.get("closed_at") if decision != "pending" else None,
                    cloud_id=cloud_id,
                ),
            )
            count += 1
    return count


# ---------------------------------------------------------------------------
# Open issues -> submission batches (phase-2 cutover, `--open-issues-only`)
# ---------------------------------------------------------------------------

STATUS_URL = "https://www.alt-cloud.org/submit/status/{token}"
MIGRATED_LABEL = "migrated-to-db"
MAX_URLS_PER_ISSUE = 5


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize_submission_url(raw: str) -> str:
    """Python mirror of `normalizeUrl` in src/lib/intake/repo.ts: lowercase scheme and host,
    drop the fragment and a default port, bare origin gets `/`. Raises ValueError."""
    parts = urlsplit(raw.strip())
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("url must be http or https")
    host = parts.hostname.lower()
    port = parts.port
    if (parts.scheme == "https" and port == 443) or (parts.scheme == "http" and port == 80):
        port = None
    netloc = host if port is None else f"{host}:{port}"
    if parts.username or parts.password:
        raise ValueError("url must not contain credentials")
    path = parts.path or "/"
    return f"{parts.scheme}://{netloc}{path}" + (f"?{parts.query}" if parts.query else "")


def _identity(url: str) -> str:
    """Idempotency key for a URL: normalized, case-insensitive, no trailing slash."""
    try:
        url = normalize_submission_url(url)
    except ValueError:
        pass
    return url.lower().rstrip("/")


def extract_issue_urls(body: str) -> list[str]:
    """The submitted URLs of an issue body (numbered list, `**URL:**` line, or any link),
    github.com links excluded, at most MAX_URLS_PER_ISSUE (the rules of the issue-based
    intake this replaces)."""
    body = body or ""
    candidates = re.findall(r"^\d+\.\s*(https?://[^\s]+)", body, re.MULTILINE)
    if not candidates:
        m = re.search(r"\*\*URL:\*\*\s*(https?://[^\s]+)", body)
        if m:
            candidates = [m.group(1).strip()]
    if not candidates:
        candidates = re.findall(r"https?://[^\s\)]+", body)
    seen: set[str] = set()
    urls: list[str] = []
    for url in candidates:
        url = url.strip().rstrip(".,;:")
        if url and url not in seen and "github.com" not in url:
            seen.add(url)
            urls.append(url)
    return urls[:MAX_URLS_PER_ISSUE]


def _latest_evaluations(comments: list[dict]) -> dict[str, tuple[dict, str, str]]:
    """identity -> (parsed evaluation, created_at, comment body), newest bot comment wins."""
    latest: dict[str, tuple[dict, str, str]] = {}
    for comment in comments:
        body = comment.get("body") or ""
        if (comment.get("user") or {}).get("type") != "Bot" or "Evaluation Results" not in body:
            continue
        for parsed in _evaluations_in(body):
            latest[_identity(parsed["url"])] = (parsed, comment.get("created_at") or _now(), body)
    return latest


def _prepare_row(url: str, evaluation: tuple[dict, str, str] | None, clouds: set[str]):
    """(row dict, note) for one URL, or (None, reason) when it must be skipped. An evaluation
    comment whose name is not README-safe is ignored (the row is queued for re-evaluation)."""
    try:
        clean = normalize_submission_url(clean_url(url))
    except ValueError as exc:
        return None, f"skipped {url}: {exc}"
    if _identity(clean) in clouds:
        return None, f"skipped {clean}: already listed as a cloud"
    row = {"url": clean, "status": "queued", "evaluated_at": _now()}
    note = "queued"
    if evaluation:
        parsed, created_at, body = evaluation
        try:
            name = clean_text("name", parsed.get("name"))
        except ValueError as exc:
            return row, f"queued (evaluation ignored: {exc})"
        score = parsed["score"]
        category = parsed.get("category")
        row.update(
            status="evaluated",
            evaluated_at=created_at,
            name=name,
            score=int(score) if score.isdigit() else None,
            criteria=_criteria_from_failed(parsed["failed"]),
            category=category if category in CATEGORIES else None,
            report_md=body,
        )
        note = "evaluated"
    return row, note


def import_open_issues(db: Db, repo: str, token: str, *, log=print) -> dict:
    """Create one batch per open `submission` issue that has URLs not yet imported.

    Returns counts plus `issues`: [{number, labels, token}] for the issues that now have a
    batch (new or from an earlier run), which `notify_issues` consumes. Never writes to GitHub.
    """
    clouds = {_identity(r["url"]) for r in db.execute("SELECT url FROM clouds")}
    counts = {"issues": [], "batches": 0, "rows": 0, "skipped": 0, "already": 0, "adopted": 0}
    issues = _github_get(f"/repos/{repo}/issues", token, {"labels": "submission", "state": "open"})
    for issue in sorted(issues, key=lambda i: i["number"]):
        if "pull_request" in issue:
            continue
        n = issue["number"]
        evaluations = _latest_evaluations(_github_get(f"/repos/{repo}/issues/{n}/comments", token))
        urls = extract_issue_urls(issue.get("body") or "")
        urls += [
            p[0]["url"]
            for p in evaluations.values()
            if _identity(p[0]["url"]) not in {_identity(u) for u in urls}
        ]

        existing_rows = db.execute(
            "SELECT url, batch_id FROM submissions WHERE issue_number = ?", (n,)
        )
        have = {_identity(r["url"]) for r in existing_rows}
        # Rows a phase-1 import left without a batch (no status page): adopt them below.
        orphans = [r for r in existing_rows if r["batch_id"] is None]
        rows = []
        for url in urls:
            if _identity(url) in have:
                counts["already"] += 1
                log(f"#{n} {url}: already imported")
                continue
            row, note = _prepare_row(url, evaluations.get(_identity(url)), clouds)
            if row is None:
                counts["skipped"] += 1
                log(f"#{n} {note}")
                continue
            if _identity(row["url"]) in {_identity(r["url"]) for r in rows}:
                continue  # same URL twice in one issue
            log(f"#{n} {row['url']}: {note}")
            rows.append(row)

        if rows or orphans:
            token_ = secrets.token_urlsafe(32)
            ts = _now()
            stmts = [
                (
                    "INSERT INTO submission_batches (token, notes, source, ip_hash, created_at)"
                    " VALUES (?, ?, 'issue-import', NULL, ?)",
                    (token_, f"Imported from GitHub issue #{n}", ts),
                )
            ]
            if orphans:
                # Same batch as the insert, status/evaluation untouched (never requeued).
                stmts.append(
                    (
                        "UPDATE submissions SET batch_id ="
                        " (SELECT id FROM submission_batches WHERE token = ?)"
                        " WHERE issue_number = ? AND batch_id IS NULL",
                        (token_, n),
                    )
                )
                counts["adopted"] += len(orphans)
                for r in orphans:
                    log(f"#{n} {r['url']}: adopted into a new batch (kept its status)")
            for r in rows:
                stmts.append(
                    (
                        "INSERT INTO submissions (issue_number, url, name, score, criteria,"
                        " category,"
                        " tags, decision, report_md, evaluated_at, batch_id, status, suggested,"
                        " status_changed_at)"
                        " VALUES (?, ?, ?, ?, ?, ?, '[]', 'pending', ?, ?,"
                        " (SELECT id FROM submission_batches WHERE token = ?), ?, ?, ?)",
                        (
                            n,
                            r["url"],
                            r.get("name"),
                            r.get("score"),
                            json.dumps(r.get("criteria", {}), ensure_ascii=False),
                            r.get("category"),
                            r.get("report_md"),
                            r["evaluated_at"],
                            token_,
                            r["status"],
                            json.dumps(
                                {"name": r.get("name"), "category": r.get("category")}
                                if r["status"] == "evaluated"
                                else {}
                            ),
                            ts,
                        ),
                    )
                )
            db.batch(stmts)
            counts["batches"] += 1
            counts["rows"] += len(rows)

        existing = db.execute(
            "SELECT b.token AS token FROM submissions s JOIN submission_batches b"
            " ON b.id = s.batch_id WHERE s.issue_number = ? ORDER BY s.id LIMIT 1",
            (n,),
        )
        if existing:
            counts["issues"].append(
                {
                    "number": n,
                    "token": existing[0]["token"],
                    "labels": {lbl["name"] for lbl in issue.get("labels", [])},
                }
            )
        elif not rows:
            log(f"#{n}: nothing to import")
    return counts


def notify_issues(repo: str, gh_token: str, issues: list[dict], *, http=requests, log=print) -> int:
    """Comment the status-page URL on each imported issue and close it with `migrated-to-db`.
    Skips issues that already carry the label. Returns the number notified. This is the only
    code path here that writes to GitHub."""
    headers = {"Authorization": f"token {gh_token}", "Accept": "application/vnd.github+json"}
    base = f"{GITHUB_API}/repos/{repo}/issues"
    done = 0
    for item in issues:
        n = item["number"]
        if MIGRATED_LABEL in item["labels"]:
            log(f"#{n}: already notified")
            continue
        url = STATUS_URL.format(token=item["token"])
        body = (
            "This submission moved to the new intake system and is tracked there now: "
            f"{url}\n\nThis issue is being closed."
        )
        for method, path, payload in (
            ("post", f"/{n}/comments", {"body": body}),
            ("post", f"/{n}/labels", {"labels": [MIGRATED_LABEL]}),
            ("patch", f"/{n}", {"state": "closed", "state_reason": "completed"}),
        ):
            resp = getattr(http, method)(base + path, headers=headers, json=payload, timeout=30)
            resp.raise_for_status()
        log(f"#{n}: notified and closed")
        done += 1
    return done


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="import into an in-memory database")
    parser.add_argument("--skip-submissions", action="store_true", help="do not call GitHub")
    parser.add_argument(
        "--require-dates",
        action="store_true",
        help="fail (write nothing) if dateAdded cannot be rebuilt reliably from git",
    )
    parser.add_argument(
        "--open-issues-only",
        action="store_true",
        help="only import open `submission` issues as batches (source issue-import)",
    )
    parser.add_argument(
        "--notify-issues",
        action="store_true",
        help="with --open-issues-only: comment the status URL and close each imported issue "
        f"with the `{MIGRATED_LABEL}` label (off by default; ignored by --dry-run)",
    )
    parser.add_argument("--repo", default=DEFAULT_REPO, help="GitHub repo (owner/name)")
    parser.add_argument("--token", help="GitHub token (default: $GH_TOKEN or $GITHUB_TOKEN)")
    parser.add_argument(
        "--clouds-json",
        default=DEFAULT_CLOUDS_URL,
        help="where the clouds come from: a clouds.json file or URL (default: the live site)",
    )
    parser.add_argument(
        "--readme",
        type=Path,
        help="legacy: import the clouds from a README.md in the old list format instead",
    )
    parser.add_argument("--profiles-dir", type=Path, default=ROOT / "src" / "content" / "clouds")
    parser.add_argument(
        "--watchlist-json",
        default=DEFAULT_WATCHLIST_URL,
        help="where the watchlist comes from: a watchlist.json file or URL (default: the live site)",
    )
    parser.add_argument(
        "--watchlist",
        type=Path,
        help="legacy: import the watchlist from a WATCHLIST.md table instead",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    token = args.token or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if args.notify_issues and not args.open_issues_only:
        print("error: --notify-issues needs --open-issues-only")
        return 2
    if args.open_issues_only:
        if not token:
            print("error: open issues need --token or $GH_TOKEN/$GITHUB_TOKEN")
            return 2
        try:
            db = _memory_db() if args.dry_run else connect()
            apply_migrations(db, MIGRATIONS_DIR)
            prefix = "DRY RUN (in-memory database, nothing written): " if args.dry_run else ""
            result = import_open_issues(db, args.repo, token, log=lambda m: print(prefix + m))
            notified = 0
            if args.notify_issues and not args.dry_run:
                notified = notify_issues(args.repo, token, result["issues"])
            elif args.notify_issues:
                print(
                    "DRY RUN: --notify-issues would comment on and close "
                    f"{len(result['issues'])} issue(s); skipped"
                )
        except (ValueError, DbError, requests.RequestException) as exc:
            print(f"error: {exc}")
            return 1
        print(
            f"batches={result['batches']} rows={result['rows']} "
            f"adopted={result['adopted']} already_imported={result['already']} "
            f"skipped={result['skipped']} "
            f"notified={notified}"
        )
        return 0
    if not args.skip_submissions and not token:
        print("error: submissions need --token or $GH_TOKEN/$GITHUB_TOKEN (or --skip-submissions)")
        return 2

    try:
        db = _memory_db() if args.dry_run else connect()
        apply_migrations(db, MIGRATIONS_DIR)
        counts = {
            "clouds": (
                import_clouds(db, args.readme, require_dates=args.require_dates)
                if args.readme
                else import_cloud_entries(db, load_json_array(args.clouds_json))
            ),
            "profiles": import_profiles(db, args.profiles_dir),
            "watchlist": (
                import_watchlist(db, args.watchlist)
                if args.watchlist
                else import_watchlist_entries(db, load_json_array(args.watchlist_json))
            ),
        }
        if not args.skip_submissions:
            counts["submissions"] = import_submissions(db, args.repo, token)
    except (ValueError, DbError, requests.RequestException) as exc:
        print(f"error: {exc}")
        return 1
    print(" ".join(f"{k}={v}" for k, v in counts.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
