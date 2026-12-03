#!/usr/bin/env python3
"""
Bridge for the legacy "[Graduation] <Name>" GitHub issues.

Until the new browser-extension version reaches most users, the extension (and old site
links) still open an issue. This turns such an issue into a `graduation_requests` row
(`source='issue-import'`, status `queued`) for the matching Emerging & Unverified cloud,
dispatches `evaluate-graduation`, comments the private status-page URL and closes the issue.

Reads from the environment ONLY (never interpolated into a shell command):
  ISSUE_TITLE, ISSUE_BODY, ISSUE_NUMBER  - the issue (untrusted)
  GITHUB_REPOSITORY, GITHUB_TOKEN        - to comment on / close the issue (App token)
  GITHUB_DISPATCH_TOKEN                  - for `repository_dispatch` (best effort)
  TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, DATA_ENV, TURSO_ORG - production database (resolve-db)

The issue is NOT trusted: the cloud is matched by exact (case-insensitive) name against the
database; reason/evidence are length- and control-character-validated (invalid text is
dropped, not stored); evidence must be a public http(s) URL; comments are fixed text plus the
status URL, so no issue content is ever echoed back. Re-delivery of the same issue creates no
second row (an audit_log marker keyed by the issue number is written in the same batch).
Production only: the issue-import path has no preview.
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from secrets import token_urlsafe

import requests

sys.path.insert(0, os.path.dirname(__file__))

from lib.clouds_repo import get_cloud  # noqa: E402
from lib.db import Db, connect  # noqa: E402
from lib.db_target import resolve_target  # noqa: E402
from lib.dispatch import dispatch  # noqa: E402
from lib.readme_text import clean_free_text, clean_url  # noqa: E402

STATUS_BASE = "https://www.alt-cloud.org/graduate/status/"
ACTOR = "bot:graduation-bridge"
ACTION = "graduation.import"
MAX_OPEN_PER_CLOUD = 3
OPEN_STATUSES = ("queued", "evaluating", "evaluated", "approving")
MAX_BODY = 20_000  # only this much of an issue body is ever parsed
MAX_NAME = 200
HTTP_TIMEOUT = 10
API = "https://api.github.com/repos"

_SERVICE_RE = re.compile(r"\*\*Service:\*\*[ \t]*\[([^\]\n]{1,201})\]\(")
_TITLE_RE = re.compile(r"^\[Graduation(?:\s+Request)?\][ \t]*(.+)$", re.IGNORECASE)
_REASON_RE = re.compile(
    r"\*\*Why they should graduate[^\n]*\*\*:?[ \t]*(.*?)(?=\n[ \t]*\*\*Evidence|\n[ \t]*---|\Z)",
    re.DOTALL,
)
_EVIDENCE_RE = re.compile(r"\*\*Evidence[^\n]*\*\*:?[ \t]*(.*?)(?=\n[ \t]*---|\Z)", re.DOTALL)
_URL_IN_TEXT = re.compile(r"https?://[^\s<>\"'`]+", re.IGNORECASE)

COMMENT_CREATED = (
    "Thanks! Graduation requests now live on the website. We created a request for this "
    "listing and it is being evaluated. Follow it on its private status page:\n\n{url}\n\n"
    "This issue is being closed; no further action is needed here."
)
COMMENT_NO_NAME = (
    "We could not tell which listing this graduation request is about. Please request a "
    "re-check from the listing's page on https://www.alt-cloud.org/ instead. Closing this issue."
)
COMMENT_NO_MATCH = (
    "We could not find a listing with that exact name. Graduation requests re-check a service "
    "that is already listed as Emerging & Unverified; to suggest a new service, open an "
    "issue on https://github.com/datum-cloud/awesome-alt-clouds. Closing this issue."
)
COMMENT_NOT_UNVERIFIED = (
    "That listing is not flagged Emerging & Unverified, so there is nothing to graduate. "
    "Closing this issue."
)
COMMENT_LIMIT = (
    "That listing already has several open graduation requests under review, so no new one was "
    "created. Closing this issue."
)


@dataclass
class ParsedIssue:
    name: str | None
    reason: str | None = None
    evidence: str | None = None


def _free_text(field: str, value: str | None) -> str | None:
    try:
        return clean_free_text(field, value)
    except ValueError:
        return None  # invalid text is dropped, it never blocks a legitimate request


def _evidence_url(text: str | None) -> str | None:
    match = _URL_IN_TEXT.search(text or "")
    if not match:
        return None
    try:
        return clean_url(match.group(0).rstrip(".,;:!?)]}"))
    except ValueError:
        return None


def parse_issue(title: str, body: str) -> ParsedIssue:
    """Which cloud the issue is about plus its (validated) reason and evidence URL."""
    body = (body or "")[:MAX_BODY]
    name = None
    match = _SERVICE_RE.search(body)
    if match:
        name = match.group(1).strip()
    else:
        title_match = _TITLE_RE.match((title or "").strip()[:MAX_BODY])
        if title_match:
            name = title_match.group(1).strip()
    if not name or len(name) > MAX_NAME:
        name = None
    reason = _REASON_RE.search(body)
    evidence = _EVIDENCE_RE.search(body)
    return ParsedIssue(
        name=name,
        reason=_free_text("reason", reason.group(1) if reason else None),
        evidence=_evidence_url(evidence.group(1) if evidence else None),
    )


class GitHub:
    """The three GitHub issue calls the bridge needs (comment, close, open?)."""

    def __init__(self, repo: str, token: str):
        self.repo = repo
        self._headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }

    def _url(self, number: int) -> str:
        return f"{API}/{self.repo}/issues/{number}"

    def comment(self, number: int, body: str) -> None:
        resp = requests.post(
            self._url(number) + "/comments",
            headers=self._headers,
            json={"body": body},
            timeout=HTTP_TIMEOUT,
        )
        resp.raise_for_status()

    def close(self, number: int) -> None:
        resp = requests.patch(
            self._url(number),
            headers=self._headers,
            json={"state": "closed", "state_reason": "completed"},
            timeout=HTTP_TIMEOUT,
        )
        resp.raise_for_status()

    def is_open(self, number: int) -> bool:
        resp = requests.get(self._url(number), headers=self._headers, timeout=HTTP_TIMEOUT)
        resp.raise_for_status()
        return resp.json().get("state") == "open"


def _imported(db: Db, issue_number: int) -> dict | None:
    rows = db.execute(
        "SELECT g.id AS id, g.token AS token FROM audit_log a"
        " JOIN graduation_requests g ON g.id = a.target_id"
        " WHERE a.action = ? AND a.target_type = 'graduation'"
        " AND json_extract(a.payload, '$.issue') = ? ORDER BY a.id LIMIT 1",
        (ACTION, issue_number),
    )
    return rows[0] if rows else None


def _insert(db: Db, issue_number: int, cloud_id: int, parsed: ParsedIssue) -> dict | None:
    """Insert the request and its issue marker atomically; None when the per-cloud cap of open
    requests is reached (or a concurrent run already imported this issue)."""
    now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    marks = ", ".join("?" for _ in OPEN_STATUSES)
    db.batch(
        [
            (
                "INSERT INTO graduation_requests (cloud_id, token, reason, evidence, source,"
                " status, created_at, status_changed_at)"
                " SELECT ?, ?, ?, ?, 'issue-import', 'queued', ?, ?"
                " WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE action = ?"
                " AND json_extract(payload, '$.issue') = ?)"
                f" AND (SELECT count(*) FROM graduation_requests WHERE cloud_id = ?"
                f" AND status IN ({marks})) < ?",
                [
                    cloud_id,
                    token_urlsafe(32),
                    parsed.reason,
                    parsed.evidence,
                    now,
                    now,
                    ACTION,
                    issue_number,
                    cloud_id,
                    *OPEN_STATUSES,
                    MAX_OPEN_PER_CLOUD,
                ],
            ),
            (
                "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)"
                " SELECT ?, ?, 'graduation', last_insert_rowid(), ?, ? WHERE changes() > 0",
                [ACTOR, ACTION, json.dumps({"issue": issue_number}), now],
            ),
        ]
    )
    return _imported(db, issue_number)


def _explain_and_close(gh, number: int, text: str) -> None:
    gh.comment(number, text)
    gh.close(number)


def _dispatch_evaluate(graduation_id: int) -> None:
    dispatch("evaluate-graduation", {"id": graduation_id}, resolve_target({"target": "production"}))


def run(db: Db, gh, issue_number: int, title: str, body: str) -> str:
    """Bridge one issue. Returns "created", "duplicate" (already imported), "no-name",
    "no-match", "not-unverified" or "limit". GitHub errors propagate (the row is already
    committed and dispatched by then; a re-run finishes the comment/close)."""
    existing = _imported(db, issue_number)
    if existing:
        # Re-delivery. If a previous run died before closing the issue, finish the job.
        if gh.is_open(issue_number):
            _dispatch_evaluate(existing["id"])
            _explain_and_close(
                gh, issue_number, COMMENT_CREATED.format(url=STATUS_BASE + existing["token"])
            )
        return "duplicate"

    parsed = parse_issue(title, body)
    if not parsed.name:
        _explain_and_close(gh, issue_number, COMMENT_NO_NAME)
        return "no-name"
    cloud = get_cloud(db, name=parsed.name)
    if cloud is None:
        _explain_and_close(gh, issue_number, COMMENT_NO_MATCH)
        return "no-match"
    if not cloud.unverified:
        _explain_and_close(gh, issue_number, COMMENT_NOT_UNVERIFIED)
        return "not-unverified"

    created = _insert(db, issue_number, cloud.id, parsed)
    if created is None:
        _explain_and_close(gh, issue_number, COMMENT_LIMIT)
        return "limit"
    _dispatch_evaluate(created["id"])  # best effort; the sweep re-dispatches a missed one
    _explain_and_close(gh, issue_number, COMMENT_CREATED.format(url=STATUS_BASE + created["token"]))
    return "created"


def main() -> int:
    raw_number = os.environ.get("ISSUE_NUMBER", "")
    if not re.fullmatch(r"[1-9]\d{0,9}", raw_number):
        print("ERROR: ISSUE_NUMBER is not a positive integer", file=sys.stderr)
        return 1
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    token = os.environ.get("GITHUB_TOKEN", "")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo) or not token:
        print("ERROR: GITHUB_REPOSITORY / GITHUB_TOKEN are not set", file=sys.stderr)
        return 1
    try:
        outcome = run(
            connect(),
            GitHub(repo, token),
            int(raw_number),
            os.environ.get("ISSUE_TITLE", ""),
            os.environ.get("ISSUE_BODY", ""),
        )
    except Exception as exc:
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    print(f"Issue {raw_number}: {outcome}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
