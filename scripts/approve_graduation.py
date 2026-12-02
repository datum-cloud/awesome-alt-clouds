#!/usr/bin/env python3
"""
Graduate one cloud (by graduation request id): clear its Emerging & Unverified flag.

Usage: approve_graduation.py --id <graduation_request_id>

Run by `approve-graduation.yml` after an admin clicked Approve in the console, which moved
the row `evaluated -> approving` and stored the chosen `target_category`. The cloud's
`unverified` flag is cleared, its score and tags refreshed from the evaluation and it moves
to `target_category` (usually the one it already sits in). The cloud update and the
`approving -> approved` transition (plus its audit row) are written in ONE atomic batch, then
`data-changed` is dispatched (production only, best effort) so sync-readme.yml re-renders
README.md.

* A row already `approved` is a no-op (exit 0, nothing changed): re-runs are safe.
* A row in any other state than `approving` is refused (exit 1, nothing changed): only an
  admin POST can lead to a graduation.
* On a validation or database error the row goes `approving -> evaluated` with `last_error`
  so the admin sees why, and the run exits 1.

Unlike the evaluation scripts this one is NOT fail-open: a silently lost approval is worse
than a red run. Name, url, description and date_added are never rewritten here (only score, tags, category
and the flag, in a narrow update guarded by `unverified = 1`), so no free text from the request reaches README.md.
"""

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from evaluate_graduation import cloud_by_id  # noqa: E402
from lib.clouds_repo import graduate_cloud_stmts  # noqa: E402
from lib.db import Db, connect  # noqa: E402
from lib.intake_mode import server_mode_active  # noqa: E402
from lib.db_target import resolve_target  # noqa: E402
from lib.dispatch import dispatch  # noqa: E402
from lib.entry_format import invalid_tags  # noqa: E402
from lib.intake_repo import get_graduation, transition, transition_stmts  # noqa: E402
from lib.taxonomy import CATEGORIES, WORKLOAD, WORKLOAD_TAGS  # noqa: E402

ACTOR = "bot:approve-graduation"
MAX_ERROR = 500


def _fail(db: Db, gid: int, message: str) -> str:
    """Return the row to `evaluated` with the reason; the run is reported as failed."""
    print(f"ERROR: graduation request {gid}: {message}", file=sys.stderr)
    try:
        transition(
            db,
            "graduation_requests",
            gid,
            "approving",
            "evaluated",
            actor=ACTOR,
            action="graduation.approve_failed",
            fields={"last_error": message[:MAX_ERROR]},
        )
    except Exception as exc:  # the row stays `approving`; the sweep will retry it
        print(f"WARNING: could not return graduation {gid} to evaluated: {exc}", file=sys.stderr)
    return "failed"


def _final_tags(suggested: dict, category: str, existing: tuple[str, ...] = ()) -> tuple[str, ...]:
    raw = suggested.get("tags") or []
    if not isinstance(raw, list) or not all(isinstance(t, str) for t in raw):
        raise ValueError("suggested tags must be a list of text")
    bad = invalid_tags(raw)
    if bad:
        raise ValueError(f"invalid tags: {', '.join(bad)}")
    tags = list(dict.fromkeys(raw))
    if category != WORKLOAD:  # workload tags only apply to Workload Clouds
        tags = [t for t in tags if t not in WORKLOAD_TAGS]
    if not tags:
        # Never replace curated tags with nothing (there is no admin UI to clear them): keep
        # the cloud's existing tags, minus workload tags when it leaves Workload Clouds.
        tags = [t for t in existing if category == WORKLOAD or t not in WORKLOAD_TAGS]
    return tuple(tags)


def approve_one(db: Db, gid: int) -> str:
    """Graduate for request `gid`. Returns "approved", "already-approved", "failed" (row sent
    back to `evaluated`, or already moved by someone else) or "refused" (row not in
    `approving`; nothing changed). Never raises for a bad row: any error becomes "failed"."""
    rows = db.execute("SELECT status FROM graduation_requests WHERE id = ?", (gid,))
    if not rows:
        print(f"ERROR: no graduation request {gid}", file=sys.stderr)
        return "refused"
    status = rows[0]["status"]
    if status == "approved":
        print(f"Graduation request {gid} is already approved, nothing to do")
        return "already-approved"
    if status != "approving":
        print(
            f"ERROR: graduation request {gid} is '{status}', not 'approving'; refusing",
            file=sys.stderr,
        )
        return "refused"

    try:
        row = get_graduation(db, gid)
        if not isinstance(row.criteria, dict) or not isinstance(row.suggested, dict):
            raise ValueError("criteria/suggested are not JSON objects")
        cloud = cloud_by_id(db, row.cloud_id)
        if cloud is None:
            raise ValueError(f"cloud {row.cloud_id} no longer exists")
        if not cloud.unverified:
            raise ValueError(f"{cloud.name!r} is not flagged Emerging & Unverified")
        # Re-validate everything from the row (never trust it): category, score, tags.
        category = row.target_category or cloud.category
        if category not in CATEGORIES:
            raise ValueError(f"unknown category {category!r}")
        if row.score not in (2, 3):
            raise ValueError(f"score must be 2 or 3, got {row.score!r}")
        tags = _final_tags(row.suggested, category, tuple(cloud.tags))
        # The transition goes FIRST and is strict: if the row is no longer `approving` the
        # audit insert fails and the whole batch rolls back, so the cloud is not touched.
        stmts, _ = transition_stmts(
            "graduation_requests",
            gid,
            "approving",
            "approved",
            actor=ACTOR,
            action="graduation.approved",
            fields={"target_category": category, "last_error": None},
            strict=True,
        )
        # Narrow update (score/flag/category/tags only, `WHERE unverified = 1`): a second approval
        # for the same cloud aborts this batch, and a concurrent edit of other columns survives.
        stmts = [
            *stmts,
            *graduate_cloud_stmts(cloud.id, score=row.score, category=category, tags=tags),
        ]
    except Exception as exc:  # a row must never stay `approving` for the sweep to loop on
        return _fail(db, gid, f"{type(exc).__name__}: {exc}")

    try:
        db.batch(stmts)
    except Exception as exc:
        try:
            current = db.execute("SELECT status FROM graduation_requests WHERE id = ?", (gid,))
            if current and current[0]["status"] == "approved":
                return "already-approved"  # a concurrent run won
        except Exception:
            pass
        return _fail(db, gid, f"{type(exc).__name__}: {exc}")
    print(f"Graduated {cloud.name} ({category}, {row.score}/3)")
    return "approved"


def _dispatch_data_changed() -> None:
    """Tell sync-readme.yml the data changed. Production only; best effort (never raises)."""
    if os.environ.get("DATA_ENV") != "production":
        return
    dispatch("data-changed", {}, resolve_target({"target": "production"}))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    parser.add_argument("--id", type=int, required=True, help="graduation request id")
    args = parser.parse_args(argv)
    try:
        db = connect()
        if server_mode_active(db):
            print("INTAKE_RUNNER=server: the server runs intake, nothing to do")
            return 0
        outcome = approve_one(db, args.id)
    except Exception as exc:  # unreachable database, etc.
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    if outcome == "approved":
        _dispatch_data_changed()
    return 0 if outcome in ("approved", "already-approved") else 1


if __name__ == "__main__":
    sys.exit(main())
