#!/usr/bin/env python3
"""
Approve one submission (by database id) into the clouds table.

Usage: approve_submission.py --id <submission_id>

Run by `approve-submission.yml` after an admin clicked Approve in the console, which moved
the row `evaluated -> approving` and stored the admin's `overrides`. The cloud is built from
`suggested` merged with `overrides` (overrides win). The cloud, its tags, a draft profile and
the `approving -> approved` transition (sets `cloud_id`, the legacy `decision`, and the audit
row) and the removal of the candidate's watchlist row, when one exists (a promoted candidate
leaves the watchlist; matched by exact normalized URL), are written in ONE atomic batch, then
`data-changed` is dispatched (production only, best effort).

* A row already `approved` is a no-op (exit 0, nothing inserted): re-runs are safe.
* A row in any other state than `approving` is refused (exit 1, nothing changed): only an
  admin POST can lead to an approval.
* On a validation/duplicate/database error the row goes `approving -> evaluated` with
  `last_error` so the admin sees why, and the run exits 1.

Unlike the other pipeline scripts this one is NOT fail-open: a silently lost approval is
worse than a red run.
"""

import argparse
import os
import sys
from datetime import UTC, datetime
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(__file__))

from generate_cloud_profile import build_profile  # noqa: E402
from lib.clouds_repo import CloudRow, insert_cloud_stmts, validate_new_cloud  # noqa: E402
from lib.db import Db, connect  # noqa: E402
from lib.intake_mode import server_mode_active  # noqa: E402
from lib.db_target import resolve_target  # noqa: E402
from lib.dispatch import dispatch  # noqa: E402
from lib.intake_repo import get_submission, transition, transition_stmts  # noqa: E402
from lib.profiles_repo import upsert_profile_stmts  # noqa: E402
from lib.readme_text import clean_text, clean_url  # noqa: E402

ACTOR = "bot:approve-submission"
MAX_ERROR = 500


class ApprovalError(Exception):
    """A submission could not be approved; nothing was written."""

    def __init__(self, service_name: str, reason: str):
        super().__init__(f"{service_name}: {reason}")
        self.service_name = service_name
        self.reason = reason


def merged_service(sub) -> dict:
    """`suggested` overlaid with `overrides` (overrides win, None values are ignored).

    Fallbacks are the row's own columns (url, score, category, tags, name), mirroring the
    admin API's effective-value resolution: phase-1 rows have `suggested = '{}'`."""
    service: dict = {
        "url": sub.url,
        "score": sub.score,
        "tags": list(sub.tags or []),
        "category": sub.category,
    }
    for source in (sub.suggested or {}, sub.overrides or {}):
        for key, value in source.items():
            if value is not None:
                service[key] = value
    if not service.get("name") and sub.name:
        service["name"] = sub.name
    return service


def _cloud_row(service: dict, today: str) -> CloudRow:
    missing = [k for k in ("name", "url", "description", "category", "score") if not service.get(k)]
    if missing:
        raise ValueError(f"submission is missing fields: {', '.join(missing)}")
    return CloudRow(
        name=service["name"],
        url=service["url"],
        description=service["description"],
        score=service["score"],
        category=service["category"],
        unverified=bool(service.get("unverified", False)),
        tags=tuple(service.get("tags") or ()),
        date_added=today,
    )


def _url_variants(*urls: str) -> list[str]:
    """The URLs as given, plus (for a bare origin only) the spelling with / without the
    trailing slash: `https://x.example` and `https://x.example/` are the same normalized URL."""
    out: list[str] = []
    for url in urls:
        if not url:
            continue
        candidates = [url]
        if urlsplit(url).path in ("", "/"):
            candidates += [url.rstrip("/"), url.rstrip("/") + "/"]
        for candidate in candidates:
            if candidate not in out:
                out.append(candidate)
    return out


def _watchlist_removal_stmts(*urls: str) -> list:
    """Delete the watchlist row(s) for these URLs (and their evidence): a promoted candidate
    leaves the watchlist with its approval. Matches the exact normalized URL only."""
    variants = _url_variants(*urls)
    marks = ", ".join("?" for _ in variants)
    return [
        (
            "DELETE FROM watchlist_evidence WHERE watchlist_id IN"
            f" (SELECT id FROM watchlist WHERE url IN ({marks}))",
            variants,
        ),
        (f"DELETE FROM watchlist WHERE url IN ({marks})", variants),
    ]


def _fail(db: Db, sid: int, error: ApprovalError) -> str:
    """Return the row to `evaluated` with the reason; the run is reported as failed."""
    print(f"ERROR: submission {sid}: {error}", file=sys.stderr)
    try:
        transition(
            db,
            "submissions",
            sid,
            "approving",
            "evaluated",
            actor=ACTOR,
            action="submission.approve_failed",
            fields={"last_error": error.reason[:MAX_ERROR]},
        )
    except Exception as exc:  # the row stays `approving`; the sweep will retry it
        print(f"WARNING: could not return submission {sid} to evaluated: {exc}", file=sys.stderr)
    return "failed"


def approve_one(db: Db, sid: int, *, today: str) -> str:
    """Approve submission `sid`. Returns "approved", "already-approved", "failed" (row sent
    back to `evaluated`, or already moved by someone else) or "refused" (row not in
    `approving`; nothing changed). Never raises for a bad row: any error becomes "failed"."""
    rows = db.execute("SELECT status FROM submissions WHERE id = ?", (sid,))
    if not rows:
        print(f"ERROR: no submission {sid}", file=sys.stderr)
        return "refused"
    status = rows[0]["status"]
    if status == "approved":
        print(f"Submission {sid} is already approved, nothing to do")
        return "already-approved"
    if status != "approving":
        print(f"ERROR: submission {sid} is '{status}', not 'approving'; refusing", file=sys.stderr)
        return "refused"

    name = "?"
    try:
        sub = get_submission(db, sid)
        if not isinstance(sub.suggested, dict) or not isinstance(sub.overrides, dict):
            raise ValueError("suggested/overrides are not JSON objects")
        service = merged_service(sub)
        name = str(service.get("name") or "?")
        # Validate the MERGED values (never trust the stored blobs) before any spend or write.
        service["name"] = clean_text("name", service.get("name"))
        service["description"] = clean_text("description", service.get("description"))
        service["url"] = clean_url(service.get("url"))
        row = _cloud_row(service, today)
        slug = validate_new_cloud(db, row, strict_text=True)

        stmts: list = []
        # The transition goes FIRST and is strict: if the row is no longer `approving` the
        # audit insert fails and the whole batch rolls back, so nothing below is written.
        t_stmts, payload = transition_stmts(
            "submissions",
            sid,
            "approving",
            "approved",
            actor=ACTOR,
            action="submission.approved",
            fields={"decision": "approved", "decided_at": today, "last_error": None},
            strict=True,
        )
        stmts.extend(t_stmts)
        stmts.extend(insert_cloud_stmts(row, slug))
        profile = build_profile({**service, "name": row.name, "url": row.url, "score": row.score})
        if profile is not None:
            try:
                stmts.extend(upsert_profile_stmts(profile, overwrite=False, cloud_url=row.url))
            except ValueError as exc:
                print(f"WARNING: skipping profile for {row.name}: {exc}", file=sys.stderr)
        # Still behind the strict transition: a lost CAS rolls this back with everything else.
        stmts.extend(_watchlist_removal_stmts(row.url, sub.url))
        stmts.append(
            (
                "UPDATE submissions SET cloud_id = (SELECT id FROM clouds WHERE url = ?)"
                " WHERE id = ?",
                [row.url, sid],
            )
        )
    except Exception as exc:  # a row must never stay `approving` for the sweep to loop on
        return _fail(db, sid, ApprovalError(name, f"{type(exc).__name__}: {exc}"))

    try:
        db.batch(stmts)
    except Exception as exc:
        try:
            current = db.execute("SELECT status FROM submissions WHERE id = ?", (sid,))
            if current and current[0]["status"] == "approved":
                return "already-approved"  # a concurrent run won
        except Exception:
            pass
        return _fail(db, sid, ApprovalError(row.name, f"{type(exc).__name__}: {exc}"))
    print(f"Approved {row.name} ({row.url}) as {slug}")
    return "approved"


def service_name(sub) -> str:
    return (sub.overrides or {}).get("name") or (sub.suggested or {}).get("name") or sub.name or "?"


def _dispatch_data_changed() -> None:
    """Tell sync-readme.yml the data changed. Production only; best effort (never raises)."""
    if os.environ.get("DATA_ENV") != "production":
        return
    dispatch("data-changed", {}, resolve_target({"target": "production"}))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    parser.add_argument("--id", type=int, required=True, help="submission id to approve")
    args = parser.parse_args(argv)
    today = datetime.now(UTC).strftime("%Y-%m-%d")

    try:
        db = connect()
        if server_mode_active(db):
            print("INTAKE_RUNNER=server: the server runs intake, nothing to do")
            return 0
        outcome = approve_one(db, args.id, today=today)
    except Exception as exc:  # unreachable database, etc.
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    if outcome == "approved":
        _dispatch_data_changed()
    return 0 if outcome in ("approved", "already-approved") else 1


if __name__ == "__main__":
    sys.exit(main())
