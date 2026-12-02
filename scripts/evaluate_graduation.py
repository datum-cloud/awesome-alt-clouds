#!/usr/bin/env python3
"""
Re-evaluate one graduation request (by database id) against its cloud's current URL.

Usage: evaluate_graduation.py --id <graduation_request_id>

Run by `evaluate-graduation.yml` after the site, the browser extension or the issue bridge
queued a request for a cloud flagged Emerging & Unverified. The cloud and its URL come from
the database row, never from request text. The row moves `queued -> evaluating -> evaluated`
(score, criteria, report, the evaluator's suggestion and a suggested target category stored
on it), or `-> duplicate` when the cloud is already verified, or `-> failed` with the error.
An admin then approves or rejects it in the console.

Fail-open: any error is recorded on the row and the run exits 0. This script never writes
README.md, never touches `clouds`, and never sends `data-changed`.
"""

import argparse
import os
import sys
from datetime import UTC, datetime

sys.path.insert(0, os.path.dirname(__file__))

from evaluate_submission import (  # noqa: E402
    _CRITERIA_KEYS,
    evaluate_service,
    generate_metadata,
    generate_single_result_markdown,
)
from lib.classification import normalize_classification  # noqa: E402
from lib.clouds_repo import CloudRow, get_cloud  # noqa: E402
from lib.db import Db, connect  # noqa: E402
from lib.intake_mode import server_mode_active  # noqa: E402
from lib.intake_repo import get_graduation, transition  # noqa: E402
from lib.taxonomy import CATEGORIES  # noqa: E402

ACTOR = "bot:evaluate-graduation"
MAX_ERROR = 500


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def cloud_by_id(db: Db, cloud_id: int) -> CloudRow | None:
    rows = db.execute("SELECT slug FROM clouds WHERE id = ?", (cloud_id,))
    return get_cloud(db, slug=rows[0]["slug"]) if rows else None


def _already_verified_report(cloud: CloudRow) -> str:
    return (
        "## Already verified\n\n"
        f"**{cloud.name}** is no longer flagged Emerging & Unverified (listed under "
        f"**{cloud.category}**), so there is nothing to graduate.\n"
    )


def evaluate_row(db: Db, gid: int) -> str:
    """Evaluate one graduation request. Returns the status it ended in, or 'skipped'."""
    get_graduation(db, gid)  # unknown id -> ValueError, reported by main
    if not transition(
        db,
        "graduation_requests",
        gid,
        "queued",
        "evaluating",
        actor=ACTOR,
        action="graduation.evaluate_start",
    ):
        print(f"Graduation request {gid} is not queued; skipping")
        return "skipped"
    try:
        row = get_graduation(db, gid)
        cloud = cloud_by_id(db, row.cloud_id)
        if cloud is None:
            raise ValueError(f"cloud {row.cloud_id} no longer exists")
        if not cloud.unverified:
            transition(
                db,
                "graduation_requests",
                gid,
                "evaluating",
                "duplicate",
                actor=ACTOR,
                action="graduation.already_verified",
                fields={
                    "report_md": _already_verified_report(cloud),
                    "evaluated_at": _now(),
                    "last_error": None,
                },
            )
            return "duplicate"

        print(f"Re-evaluating {cloud.name} ({cloud.url}), currently in {cloud.category} (🔵)")
        result = evaluate_service(cloud.url)
        metadata = result.get("ai_metadata")
        if not metadata:
            metadata = generate_metadata(cloud.url, result.get("page_content", ""))
            if metadata:
                result["ai_metadata"] = metadata
        metadata = metadata or {}

        # Graduating removes the badge; the category only changes when there is a better fit.
        category = metadata.get("category")
        if category not in CATEGORIES:
            category = cloud.category
        # Tags must be valid for the category the cloud will land in.
        classified = {"category": category, "tags": metadata.get("tags") or list(cloud.tags)}
        normalize_classification(classified)
        if not classified["tags"] and cloud.tags:
            # The LLM's tags were all invalid for this category: keep the curated ones
            # (normalized for the target category) instead of wiping them on approval.
            classified["tags"] = list(cloud.tags)
            normalize_classification(classified)
        suggested = {
            "name": cloud.name,
            "description": metadata.get("description") or cloud.description,
            "category": classified["category"],
            "tags": classified["tags"],
        }
        transition(
            db,
            "graduation_requests",
            gid,
            "evaluating",
            "evaluated",
            actor=ACTOR,
            action="graduation.evaluate_finish",
            fields={
                "score": result["score"],
                "criteria": {
                    k: bool(c["passed"]) for k, c in zip(_CRITERIA_KEYS, result["criteria"])
                },
                "report_md": generate_single_result_markdown(result, result.get("ai_metadata")),
                "suggested": suggested,
                "target_category": classified["category"],
                "evaluated_at": _now(),
                "last_error": None,
            },
        )
        return "evaluated"
    except Exception as exc:  # fail-open: record the failure, never crash the job
        print(f"Evaluation of graduation request {gid} failed: {exc}", file=sys.stderr)
        try:
            transition(
                db,
                "graduation_requests",
                gid,
                "evaluating",
                "failed",
                actor=ACTOR,
                action="graduation.evaluate_fail",
                fields={"last_error": f"{type(exc).__name__}: {exc}"[:MAX_ERROR]},
            )
        except Exception as exc2:
            print(f"Could not mark graduation request {gid} failed: {exc2}", file=sys.stderr)
        return "failed"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    parser.add_argument("--id", type=int, required=True, help="graduation request id")
    args = parser.parse_args(argv)
    try:
        db = connect()
        if server_mode_active(db):
            print("INTAKE_RUNNER=server: the server runs intake, nothing to do")
            return 0
        outcome = evaluate_row(db, args.id)
    except Exception as exc:  # unknown id, unreachable database: never block the pipeline
        print(f"Warning: graduation request {args.id}: {exc}", file=sys.stderr)
        return 0
    print(f"Graduation request {args.id}: {outcome}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
