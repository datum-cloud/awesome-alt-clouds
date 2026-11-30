"""Repository for the `submissions` table (one row per evaluated submission).

Validation failures raise ValueError; database failures propagate as
`lib.db.DbError`. JSON columns (`criteria`, `tags`) are encoded with
`json.dumps(ensure_ascii=False)`.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass, field

from check_duplicates import normalize_domain
from lib.db import Db

DECISIONS = ("pending", "approved", "rejected", "duplicate", "watchlisted")

_COLUMNS = (
    "id, issue_number, url, name, score, criteria, category, tags, decision, report_md,"
    " evaluated_at, decided_at, cloud_id"
)


@dataclass
class SubmissionRow:
    issue_number: int | None
    url: str
    evaluated_at: str
    name: str | None = None
    score: int | None = None
    criteria: dict = field(default_factory=dict)
    category: str | None = None
    tags: list[str] = field(default_factory=list)
    decision: str = "pending"
    report_md: str | None = None
    decided_at: str | None = None
    cloud_id: int | None = None
    id: int | None = None
    batch_id: int | None = None
    status: str = "evaluated"
    reject_reason: str | None = None
    suggested: dict = field(default_factory=dict)
    overrides: dict = field(default_factory=dict)
    last_error: str | None = None
    status_changed_at: str | None = None


def _check_decision(decision: str) -> None:
    if decision not in DECISIONS:
        raise ValueError(f"unknown decision {decision!r}; expected one of {DECISIONS}")


def _from_db(r: dict) -> SubmissionRow:
    return SubmissionRow(
        id=r["id"],
        issue_number=r["issue_number"],
        url=r["url"],
        name=r["name"],
        score=r["score"],
        criteria=json.loads(r["criteria"]),
        category=r["category"],
        tags=json.loads(r["tags"]),
        decision=r["decision"],
        report_md=r["report_md"],
        evaluated_at=r["evaluated_at"],
        decided_at=r["decided_at"],
        cloud_id=r["cloud_id"],
    )


def record_evaluation(db: Db, row: SubmissionRow) -> int:
    """Insert the evaluation, or refresh the existing row for `(issue_number, url)`.

    A re-evaluation overwrites name/score/criteria/category/tags/report/evaluated_at
    but keeps `decision`, `decided_at` and `cloud_id`, unless the stored decision is
    still `pending`, in which case the new row's values are taken. Returns the row id.

    Note: SQLite treats NULLs as distinct in UNIQUE constraints, so rows with
    `issue_number=None` (form submissions) never conflict and always insert.
    """
    _check_decision(row.decision)
    rows = db.execute(
        "INSERT INTO submissions (issue_number, url, name, score, criteria, category, tags,"
        " decision, report_md, evaluated_at, decided_at, cloud_id)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT(issue_number, url) DO UPDATE SET"
        " name = excluded.name, score = excluded.score, criteria = excluded.criteria,"
        " category = excluded.category, tags = excluded.tags, report_md = excluded.report_md,"
        " evaluated_at = excluded.evaluated_at,"
        " decision = CASE WHEN submissions.decision = 'pending'"
        "   THEN excluded.decision ELSE submissions.decision END,"
        " decided_at = CASE WHEN submissions.decision = 'pending'"
        "   THEN excluded.decided_at ELSE submissions.decided_at END,"
        " cloud_id = CASE WHEN submissions.decision = 'pending'"
        "   THEN excluded.cloud_id ELSE submissions.cloud_id END"
        " RETURNING id",
        (
            row.issue_number,
            row.url,
            row.name,
            row.score,
            json.dumps(row.criteria, ensure_ascii=False),
            row.category,
            json.dumps(row.tags, ensure_ascii=False),
            row.decision,
            row.report_md,
            row.evaluated_at,
            row.decided_at,
            row.cloud_id,
        ),
    )
    return rows[0]["id"]


def set_decision_stmt(
    issue_number: int,
    url: str,
    decision: str,
    *,
    cloud_id: int | None = None,
    decided_at: str,
) -> tuple[str, Sequence]:
    """Statement form of `set_decision`, to run inside a larger `Db.batch`.
    Matching no row is not an error here: check `submission_exists` first."""
    _check_decision(decision)
    return (
        "UPDATE submissions SET decision = ?, cloud_id = ?, decided_at = ?"
        " WHERE issue_number = ? AND url = ?",
        (decision, cloud_id, decided_at, issue_number, url),
    )


def submission_exists(db: Db, issue_number: int, url: str) -> bool:
    return bool(
        db.execute(
            "SELECT 1 AS x FROM submissions WHERE issue_number = ? AND url = ?",
            (issue_number, url),
        )
    )


def set_decision(
    db: Db,
    issue_number: int,
    url: str,
    decision: str,
    *,
    cloud_id: int | None = None,
    decided_at: str,
) -> None:
    """Record the decision for an existing submission, optionally linking the cloud
    it produced. Raises ValueError if no such submission exists."""
    _check_decision(decision)
    updated = db.execute(
        "UPDATE submissions SET decision = ?, cloud_id = ?, decided_at = ?"
        " WHERE issue_number = ? AND url = ? RETURNING id",
        (decision, cloud_id, decided_at, issue_number, url),
    )
    if not updated:
        raise ValueError(f"no submission for issue #{issue_number} and url {url!r}")


def approve_submission_stmt(
    issue_number: int,
    url: str,
    *,
    decided_at: str,
    name: str | None = None,
    score: int | None = None,
    category: str | None = None,
    tags: list[str] | tuple[str, ...] = (),
) -> tuple[str, Sequence]:
    """Statement that marks the submission for `(issue_number, url)` approved and
    links it to the cloud with the same `url`, resolved inside the batch (so the
    cloud may be inserted earlier in the same batch).

    An upsert, so approval works even if the evaluation never recorded a row;
    in that case a row is created from the given fields, with `evaluated_at` set
    to `decided_at`. An existing row keeps its evaluation data.
    """
    return (
        "INSERT INTO submissions (issue_number, url, name, score, category, tags,"
        " decision, evaluated_at, decided_at, cloud_id)"
        " VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, (SELECT id FROM clouds WHERE url = ?))"
        " ON CONFLICT(issue_number, url) DO UPDATE SET"
        " decision = 'approved', decided_at = excluded.decided_at, cloud_id = excluded.cloud_id",
        (
            issue_number,
            url,
            name,
            score,
            category,
            json.dumps(list(tags), ensure_ascii=False),
            decided_at,
            decided_at,
            url,
        ),
    )


def list_submissions(db: Db, *, url: str | None = None) -> list[SubmissionRow]:
    sql = f"SELECT {_COLUMNS} FROM submissions"
    params: tuple = ()
    if url is not None:
        sql += " WHERE url = ?"
        params = (url,)
    return [_from_db(r) for r in db.execute(sql + " ORDER BY id", params)]


def count_submissions_for_url(db: Db, normalized_domain: str) -> int:
    """Number of submissions whose URL normalises to `normalized_domain`
    (the table stores raw URLs, so this filters in Python)."""
    rows = db.execute("SELECT url FROM submissions")
    return sum(1 for r in rows if normalize_domain(r["url"]) == normalized_domain)
