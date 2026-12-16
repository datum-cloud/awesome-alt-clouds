"""Intake repository: guarded status transitions, batch/graduation reads, stale-row sweep.

Validation failures raise ValueError; database failures propagate as `lib.db.DbError`.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Literal

from lib.db import Db
from lib.intake_status import can_transition
from lib.submissions_repo import SubmissionRow, _from_db

Table = Literal["submissions", "graduation_requests"]

_TARGET_TYPE = {"submissions": "submission", "graduation_requests": "graduation"}
_ALLOWED_FIELDS = {
    "submissions": {
        "name",
        "score",
        "criteria",
        "category",
        "tags",
        "report_md",
        "suggested",
        "overrides",
        "reject_reason",
        "last_error",
        "evaluated_at",
        "decided_at",
        "cloud_id",
        "decision",
    },
    "graduation_requests": {
        "score",
        "criteria",
        "report_md",
        "target_category",
        "reject_reason",
        "last_error",
        "suggested",
        "evaluated_at",
    },
}
_JSON_FIELDS = {"criteria", "tags", "suggested", "overrides"}


@dataclass
class GraduationRow:
    cloud_id: int
    token: str
    source: str
    created_at: str
    reason: str | None = None
    evidence: str | None = None
    status: str = "queued"
    score: int | None = None
    criteria: dict = field(default_factory=dict)
    report_md: str | None = None
    target_category: str | None = None
    reject_reason: str | None = None
    last_error: str | None = None
    ip_hash: str | None = None
    status_changed_at: str | None = None
    suggested: dict = field(default_factory=dict)
    evaluated_at: str | None = None
    id: int | None = None


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def transition_stmts(
    table: Table,
    id: int,
    src: str,
    dst: str,
    *,
    actor: str,
    action: str,
    fields: dict | None = None,
    sql_fields: dict[str, tuple[str, Sequence]] | None = None,
    strict: bool = False,
) -> tuple[list[tuple[str, Sequence]], str]:
    """The compare-and-set UPDATE and its audit insert, as statements for a larger batch.

    Returns `(stmts, payload)`; `applied(db, table, id, payload)` tells afterwards whether
    this call's UPDATE matched. `sql_fields` maps a column to `(sql expression, params)` for
    values resolved inside the batch (e.g. `cloud_id` from a cloud inserted just before).
    With `strict=True` a lost CAS makes the audit insert violate `audit_log.actor NOT NULL`,
    which aborts and rolls back the WHOLE batch (both backends are transactional). Put the
    transition FIRST and the dependent writes after it: they then commit only if the CAS won.
    """
    if table not in _TARGET_TYPE:
        raise ValueError(f"unknown table {table!r}")
    if not can_transition(src, dst):
        raise ValueError(f"illegal transition {src!r} -> {dst!r}")
    fields = fields or {}
    sql_fields = sql_fields or {}
    bad = (set(fields) | set(sql_fields)) - _ALLOWED_FIELDS[table]
    if bad:
        raise ValueError(f"unknown fields for {table}: {sorted(bad)}")
    now = _now()
    sets = ["status = ?", "status_changed_at = ?"]
    params: list = [dst, now]
    for k, v in fields.items():
        sets.append(f"{k} = ?")
        params.append(json.dumps(v, ensure_ascii=False) if k in _JSON_FIELDS else v)
    for k, (expr, extra) in sql_fields.items():
        sets.append(f"{k} = {expr}")
        params.extend(extra)
    params += [id, src]
    nonce = uuid.uuid4().hex
    payload = json.dumps({"from": src, "to": dst, "nonce": nonce})
    insert = "INSERT INTO audit_log (actor, action, target_type, target_id, payload, created_at)"
    if strict:
        insert += " SELECT CASE WHEN changes() > 0 THEN ? ELSE NULL END, ?, ?, ?, ?, ?"
    else:
        insert += " SELECT ?, ?, ?, ?, ?, ? WHERE changes() > 0"
    stmts = [
        (f"UPDATE {table} SET {', '.join(sets)} WHERE id = ? AND status = ?", params),
        (insert, (actor, action, _TARGET_TYPE[table], id, payload, now)),
    ]
    return stmts, payload


def applied(db: Db, table: Table, id: int, payload: str) -> bool:
    """Whether the audit row for a `transition_stmts` payload exists (the CAS matched)."""
    return bool(
        db.execute(
            "SELECT 1 AS x FROM audit_log WHERE target_type = ? AND target_id = ?"
            " AND payload = ? LIMIT 1",
            (_TARGET_TYPE[table], id, payload),
        )
    )


def transition(
    db: Db,
    table: Table,
    id: int,
    src: str,
    dst: str,
    *,
    actor: str,
    action: str,
    fields: dict | None = None,
) -> bool:
    """Compare-and-set `status` src -> dst, with its audit_log row, in ONE batch.

    The audit insert only happens when the UPDATE changed a row (`changes() > 0`).
    Returns False if the row was not in `src`. Raises ValueError on an illegal
    transition, unknown table or unknown field.

    A DbError raised by the post-batch read means "unknown outcome": the batch may
    have committed, so callers must not blindly retry.
    """
    stmts, payload = transition_stmts(
        table, id, src, dst, actor=actor, action=action, fields=fields
    )
    db.batch(stmts)
    return applied(db, table, id, payload)


_SUB_COLUMNS = (
    "id, issue_number, url, name, score, criteria, category, tags, decision, report_md,"
    " evaluated_at, decided_at, cloud_id, batch_id, status, reject_reason, suggested,"
    " overrides, last_error, status_changed_at"
)


def _sub_from_db(r: dict) -> SubmissionRow:
    row = _from_db(r)
    row.batch_id = r["batch_id"]
    row.status = r["status"]
    row.reject_reason = r["reject_reason"]
    row.suggested = json.loads(r["suggested"])
    row.overrides = json.loads(r["overrides"])
    row.last_error = r["last_error"]
    row.status_changed_at = r["status_changed_at"]
    return row


def get_submission(db: Db, id: int) -> SubmissionRow:
    rows = db.execute(f"SELECT {_SUB_COLUMNS} FROM submissions WHERE id = ?", (id,))
    if not rows:
        raise ValueError(f"no submission {id}")
    return _sub_from_db(rows[0])


def get_batch_submissions(db: Db, batch_id: int) -> list[SubmissionRow]:
    rows = db.execute(
        f"SELECT {_SUB_COLUMNS} FROM submissions WHERE batch_id = ? ORDER BY id", (batch_id,)
    )
    return [_sub_from_db(r) for r in rows]


def get_graduation(db: Db, id: int) -> GraduationRow:
    rows = db.execute("SELECT * FROM graduation_requests WHERE id = ?", (id,))
    if not rows:
        raise ValueError(f"no graduation request {id}")
    r = rows[0]
    return GraduationRow(
        id=r["id"],
        cloud_id=r["cloud_id"],
        token=r["token"],
        reason=r["reason"],
        evidence=r["evidence"],
        source=r["source"],
        status=r["status"],
        score=r["score"],
        criteria=json.loads(r["criteria"]),
        suggested=json.loads(r["suggested"]),
        evaluated_at=r["evaluated_at"],
        report_md=r["report_md"],
        target_category=r["target_category"],
        reject_reason=r["reject_reason"],
        last_error=r["last_error"],
        ip_hash=r["ip_hash"],
        created_at=r["created_at"],
        status_changed_at=r["status_changed_at"],
    )


def stale_rows(
    db: Db, table: Table, statuses: tuple[str, ...], older_than_minutes: int
) -> list[int]:
    """Ids of rows in any of `statuses` whose `status_changed_at` is older than the cutoff.
    Rows with NULL `status_changed_at` are treated as stale."""
    if table not in _TARGET_TYPE:
        raise ValueError(f"unknown table {table!r}")
    if not statuses:
        return []
    cutoff = (datetime.now(UTC) - timedelta(minutes=older_than_minutes)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    marks = ", ".join("?" for _ in statuses)
    rows = db.execute(
        f"SELECT id FROM {table} WHERE status IN ({marks})"
        " AND (status_changed_at IS NULL OR status_changed_at < ?) ORDER BY id",
        (*statuses, cutoff),
    )
    return [r["id"] for r in rows]
