#!/usr/bin/env python3
"""Re-dispatch intake rows that were never picked up (production only).

* `queued` and `approving` submissions / graduation requests older than 10 minutes are
  dispatched again (the original dispatch failed or its job died before the CAS).
* `evaluating` rows older than 30 minutes belong to a crashed job: they go back to `queued`
  and are dispatched in the same run.

Dispatch is best-effort and idempotent: the jobs start with a compare-and-set, so a double
dispatch does no work twice. Fail-open: errors are logged, exit code is always 0.
"""

from __future__ import annotations

import logging
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from lib.db import Db, connect  # noqa: E402
from lib.intake_mode import server_mode_active  # noqa: E402
from lib.db_target import resolve_target  # noqa: E402
from lib.dispatch import dispatch  # noqa: E402
from lib.intake_repo import stale_rows, transition  # noqa: E402

STALE_MINUTES = 10
EVALUATING_STALE_MINUTES = 30


def _batches_and_singles(db: Db, ids: list[int]) -> tuple[list[int], list[int]]:
    """Split submission ids into distinct batch ids and ids of rows that have no batch."""
    batches: set[int] = set()
    singles: list[int] = []
    for sid in ids:
        rows = db.execute("SELECT batch_id FROM submissions WHERE id = ?", (sid,))
        batch_id = rows[0]["batch_id"] if rows else None
        if batch_id is None:
            singles.append(sid)
        else:
            batches.add(batch_id)
    return sorted(batches), singles


def sweep(db: Db, *, dispatch_fn) -> dict[str, int]:
    """`dispatch_fn(event_type, payload) -> bool`. Returns counts per event (successful
    dispatches only) plus `requeued` for rows moved evaluating -> queued."""
    counts = {
        "evaluate-submission": 0,
        "approve-submission": 0,
        "evaluate-graduation": 0,
        "approve-graduation": 0,
        "requeued": 0,
    }

    def send(event: str, payload: dict) -> None:
        if dispatch_fn(event, payload):
            counts[event] += 1

    for table, evaluate_event in (
        ("submissions", "evaluate-submission"),
        ("graduation_requests", "evaluate-graduation"),
    ):
        requeued: list[int] = []
        for rid in stale_rows(db, table, ("evaluating",), EVALUATING_STALE_MINUTES):
            try:
                if transition(
                    db, table, rid, "evaluating", "queued", actor="sweep", action="sweep.requeue"
                ):
                    counts["requeued"] += 1
                    requeued.append(rid)
            except Exception as exc:
                logging.warning("sweep: could not requeue %s %s: %s", table, rid, exc)

        # Just-requeued rows have a fresh status_changed_at, so add them explicitly.
        queued = sorted({*stale_rows(db, table, ("queued",), STALE_MINUTES), *requeued})
        if table == "submissions":
            batches, singles = _batches_and_singles(db, queued)
            for b in batches:
                send(evaluate_event, {"batch_id": b})
            for sid in singles:
                send(evaluate_event, {"submission_id": sid})
        else:
            for gid in queued:
                send(evaluate_event, {"id": gid})

    approve_events = (("submissions", "approve-submission"), ("graduation_requests", "approve-graduation"))
    for table, event in approve_events:
        for rid in stale_rows(db, table, ("approving",), STALE_MINUTES):
            send(event, {"id": rid})
    return counts


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        if os.environ.get("DATA_ENV", "production") != "production":
            logging.warning("sweep runs against production only; DATA_ENV=%s, skipping",
                            os.environ.get("DATA_ENV"))
            return 0
        target = resolve_target({"target": "production"})
        db = connect()
        if server_mode_active(db):
            logging.info("INTAKE_RUNNER=server: the server runs intake, nothing to do")
            return 0
        counts = sweep(db, dispatch_fn=lambda ev, p: dispatch(ev, p, target))
        logging.info("sweep: %s", counts)
    except Exception as exc:
        logging.warning("sweep failed (fail-open): %s", exc)
    return 0


if __name__ == "__main__":
    sys.exit(main())
