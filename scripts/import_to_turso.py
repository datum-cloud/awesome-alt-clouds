#!/usr/bin/env python3
"""One-shot importer: README.md, MDX profiles, WATCHLIST.md and GitHub submission
issues -> the Turso (libSQL) database.

Usage:
  python scripts/import_to_turso.py [--skip-submissions] [--dry-run] [--require-dates]

The database comes from $TURSO_DATABASE_URL / $TURSO_AUTH_TOKEN (see
scripts/lib/db.py). `--dry-run` imports into a throwaway in-memory database and
prints the counts, so the real data can be checked without touching anything
(it ignores $DATA_ENV / $TURSO_DATABASE_URL entirely).

dateAdded is rebuilt from the README's git history. When git is missing, the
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
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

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
from lib.submissions_repo import SubmissionRow, record_evaluation  # noqa: E402
from lib.watchlist_repo import WatchlistRow, upsert_watchlist  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS_DIR = ROOT / "db" / "migrations"
DEFAULT_REPO = "datum-cloud/awesome-alt-clouds"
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

    with open(readme_path, "r", encoding="utf-8") as f:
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
    entries = parse_watchlist(Path(path).read_text(encoding="utf-8"))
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
    parser.add_argument("--repo", default=DEFAULT_REPO, help="GitHub repo (owner/name)")
    parser.add_argument("--token", help="GitHub token (default: $GH_TOKEN or $GITHUB_TOKEN)")
    parser.add_argument("--readme", type=Path, default=ROOT / "README.md")
    parser.add_argument("--profiles-dir", type=Path, default=ROOT / "src" / "content" / "clouds")
    parser.add_argument("--watchlist", type=Path, default=ROOT / "WATCHLIST.md")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    token = args.token or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if not args.skip_submissions and not token:
        print("error: submissions need --token or $GH_TOKEN/$GITHUB_TOKEN (or --skip-submissions)")
        return 2

    try:
        db = _memory_db() if args.dry_run else connect()
        apply_migrations(db, MIGRATIONS_DIR)
        counts = {
            "clouds": import_clouds(db, args.readme, require_dates=args.require_dates),
            "profiles": import_profiles(db, args.profiles_dir),
            "watchlist": import_watchlist(db, args.watchlist),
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
