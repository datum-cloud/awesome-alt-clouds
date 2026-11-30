"""Add a declined submission to the watchlist (database).

Required env vars:
  ISSUE_NUMBER - GitHub issue number
  GH_TOKEN or GITHUB_TOKEN - GitHub token for API access
  REPO or GITHUB_REPOSITORY - GitHub repo in owner/name format
  TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (+ DATA_ENV, TURSO_ORG) - the database to write

Writes the watchlist row and marks the issue's submission `watchlisted`; the
WATCHLIST.md table is re-rendered from the database by the sync-readme workflow.

On success it appends to $GITHUB_OUTPUT (when set):
  status=added|exists|score_zero|error   and   name=<service name>
A failed write exits 1: the admin asked for it, so it must not look like success.
"""

import os
import re
import sys
from datetime import date

import requests

sys.path.insert(0, os.path.dirname(__file__))

from lib.db import Db, DbError, connect  # noqa: E402
from lib.submissions_repo import set_decision_stmt, submission_exists  # noqa: E402
from lib.watchlist_repo import WatchlistRow, list_watchlist, upsert_watchlist_stmt  # noqa: E402


def get_comments(repo, issue_number, token):
    headers = {"Authorization": f"token {token}"}
    r = requests.get(
        f"https://api.github.com/repos/{repo}/issues/{issue_number}/comments",
        headers=headers,
        timeout=15,
    )
    r.raise_for_status()
    return r.json()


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


def _cell(text):
    """Table cells are rendered into WATCHLIST.md: keep them on one line, free of pipes."""
    return " ".join(str(text).replace("|", "/").split())


def add_to_watchlist(db: Db, issue_number, name, url, category, reason, criteria, today):
    """Write the watchlist row and mark the submission watchlisted.

    Returns False (and writes nothing) when the url is already on the watchlist.
    A missing submission row (evaluation never recorded) is logged, not fatal.
    Both writes run in one `Db.batch`: either both land or neither does.
    """
    base = url.rstrip("/")
    if any(r.url.rstrip("/") == base for r in list_watchlist(db)):
        print(f"  {url} already in watchlist — skipping.")
        return False

    stmts = [
        upsert_watchlist_stmt(
            WatchlistRow(
                name=_cell(name),
                url=url,
                category=_cell(category),
                date_added=today,
                reason_not_qualifying=_cell(reason),
                criteria_need=_cell(criteria),
                last_reviewed=today,
            )
        )
    ]
    issue = int(issue_number)
    if submission_exists(db, issue, url):
        stmts.append(set_decision_stmt(issue, url, "watchlisted", decided_at=today))
    else:
        print(
            f"WARNING: submission not marked watchlisted: no submission for issue "
            f"#{issue} and url {url!r}",
            file=sys.stderr,
        )
    db.batch(stmts)

    print(f"  Added {name} ({url}) to watchlist.")
    return True


def _write_output(status, name):
    path = os.environ.get("GITHUB_OUTPUT", "")
    if not path:
        print(f"GITHUB_OUTPUT not set; status={status} name={name}")
        return
    with open(path, "a", encoding="utf-8") as f:
        f.write(f"status={status}\n")
        f.write(f"name={_cell(name)}\n")


def main():
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    repo = os.environ.get("REPO") or os.environ.get("GITHUB_REPOSITORY")
    issue_number = os.environ.get("ISSUE_NUMBER")

    if not all([token, repo, issue_number]):
        print("ERROR: Required env vars: GH_TOKEN, REPO (or GITHUB_REPOSITORY), ISSUE_NUMBER")
        return 1

    print(f"Processing issue #{issue_number} in {repo}")
    comments = get_comments(repo, issue_number, token)
    data = parse_evaluation(comments)

    if not data.get("url"):
        print(
            "ERROR: No evaluation comment found or could not parse URL. "
            "Ensure the bot has evaluated this issue before running /watchlist."
        )
        return 1

    name = data["name"] or f"Issue #{issue_number}"
    url = data["url"]
    category = data.get("category", "To be determined")
    score = data.get("score", "?")
    failed = data.get("failed", [])

    # Only track services that show at least one qualifying signal.
    # Score 0/3 means no pricing, no self-service, and no status page —
    # there is nothing to build on and no path worth tracking.
    try:
        score_int = int(score)
    except (ValueError, TypeError):
        score_int = -1

    if score_int == 0:
        print("  Score is 0/3 — no qualifying signals found. Not adding to watchlist.")
        _write_output("score_zero", name)
        return 0

    if failed:
        reason = f"Score {score}/3: {'; '.join(c.lower() for c in failed)}"
        criteria = "; ".join(failed)
    else:
        reason = f"Score {score}/3: criteria not met"
        criteria = "See evaluation results"

    today = date.today().isoformat()
    try:
        added = add_to_watchlist(
            connect(), issue_number, name, url, category, reason, criteria, today
        )
    except DbError as exc:
        print(f"ERROR: could not write the watchlist: {exc}", file=sys.stderr)
        _write_output("error", name)
        return 1

    _write_output("added" if added else "exists", name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
