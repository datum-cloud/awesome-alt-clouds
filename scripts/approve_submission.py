#!/usr/bin/env python3
"""
Approve submissions into the database.

Reads `submission_data.json` (written by evaluate_submission.py) and the env var
ISSUE_NUMBER, then for every service writes the cloud, a draft profile and the
submission decision to Turso in ONE atomic batch: either every service of the
submission is approved or none is.

Unlike the other pipeline scripts this one is NOT fail-open: a failed write exits
1 after writing `approval_error.md` (a human-readable message a workflow can post
as an issue comment), because a silently lost approval is worse than a red run.

On success it appends `approved_names=<comma list>` to $GITHUB_OUTPUT (when set).
"""

import dataclasses
import json
import os
import sys
from datetime import UTC, datetime

sys.path.insert(0, os.path.dirname(__file__))

from generate_cloud_profile import build_profile  # noqa: E402
from lib.clouds_repo import (  # noqa: E402
    CloudRow,
    get_cloud,
    insert_cloud_stmts,
    validate_new_cloud,
)
from lib.db import Db, DbError, connect  # noqa: E402
from lib.profiles_repo import upsert_profile_stmts  # noqa: E402
from lib.submissions_repo import approve_submission_stmt  # noqa: E402

SUBMISSION_DATA = "submission_data.json"
ERROR_FILE = "approval_error.md"


class ApprovalError(Exception):
    """A submission could not be approved; nothing was written."""

    def __init__(self, service_name: str, reason: str):
        super().__init__(f"{service_name}: {reason}")
        self.service_name = service_name
        self.reason = reason


def normalize_data(data: dict) -> dict:
    """Accept both the multi-service shape and the old single-service dict."""
    if "services" in data:
        return data
    return {"services": [data], "issue_number": data.get("issue_number")}


def _cloud_row(service: dict, today: str) -> CloudRow:
    missing = [k for k in ("name", "url", "description", "category", "score") if k not in service]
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


def _already_approved(db: Db, issue_number: int, url: str) -> CloudRow | None:
    """The cloud this (issue, url) was already approved into, if any.

    Makes a workflow re-run idempotent: a submission recorded as approved whose
    linked cloud still has this url counts as done.
    """
    subs = db.execute(
        "SELECT decision, cloud_id FROM submissions WHERE issue_number = ? AND url = ?",
        [issue_number, url],
    )
    if not subs or subs[0]["decision"] != "approved" or subs[0]["cloud_id"] is None:
        return None
    cloud = get_cloud(db, url=url)
    if cloud is not None and cloud.id == subs[0]["cloud_id"]:
        return cloud
    return None


def approve(db: Db, data: dict, *, issue_number: int, today: str) -> list[CloudRow]:
    """Insert every service of `data` as a cloud with a draft profile and mark its
    submission approved, all in one batch. Returns the approved clouds, in order.

    All services are validated before anything is generated or written; a failure
    raises ApprovalError and leaves the database untouched. A profile that cannot
    be generated or stored is logged and skipped, it never blocks the approval.

    Re-running is safe: a service already approved for this issue (same url, cloud
    still present) is returned as is and not written again.
    """
    data = normalize_data(data)
    # One entry per service: ("done", cloud) or ("new", service, row, slug).
    plan: list[tuple] = []
    claimed_urls: set[str] = set()
    claimed_slugs: set[str] = set()
    for service in data.get("services") or []:
        name = str(service.get("name") or "?")
        try:
            existing = _already_approved(db, issue_number, str(service.get("url")))
            if existing is not None:
                plan.append(("done", existing))
                continue
            row = _cloud_row(service, today)
            slug = validate_new_cloud(
                db, row, claimed_urls=claimed_urls, claimed_slugs=claimed_slugs
            )
        except (ValueError, DbError) as exc:
            raise ApprovalError(name, str(exc)) from exc
        claimed_urls.add(row.url)
        claimed_slugs.add(slug)
        plan.append(("new", service, row, slug))

    prepared = [(p[1], p[2], p[3]) for p in plan if p[0] == "new"]
    stmts: list = []
    for service, row, slug in prepared:
        stmts.extend(insert_cloud_stmts(row, slug))
        profile = build_profile(service)
        if profile is not None:
            try:
                stmts.extend(upsert_profile_stmts(profile, overwrite=False, cloud_url=row.url))
            except ValueError as exc:
                print(f"WARNING: skipping profile for {row.name}: {exc}", file=sys.stderr)
        stmts.append(
            approve_submission_stmt(
                issue_number,
                row.url,
                decided_at=today,
                name=row.name,
                score=row.score,
                category=row.category,
                tags=row.tags,
            )
        )

    if stmts:
        try:
            db.batch(stmts)
        except DbError as exc:
            names = ", ".join(row.name for _, row, _ in prepared)
            raise ApprovalError(names, str(exc)) from exc

    # The batch is committed from here on: a failed read-back must not be reported
    # as a failed approval, so fall back to the rows we just wrote.
    clouds: list[CloudRow] = []
    for entry in plan:
        if entry[0] == "done":
            clouds.append(entry[1])
            continue
        _, _, row, slug = entry
        try:
            cloud = get_cloud(db, url=row.url)
        except DbError as exc:
            print(
                f"WARNING: {row.name} was approved but could not be read back: {exc}",
                file=sys.stderr,
            )
            cloud = None
        clouds.append(cloud or dataclasses.replace(row, slug=slug))
    return clouds


def _write_output(key: str, value: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT", "")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")
    else:
        print(f"GITHUB_OUTPUT not set; {key}={value}")


def _write_error(error: ApprovalError) -> None:
    with open(ERROR_FILE, "w", encoding="utf-8") as f:
        f.write(
            "## Approval failed\n\n"
            f"Could not approve **{error.service_name}**: {error.reason}\n\n"
            "Nothing was written to the database. Fix the problem and run `/approve` again.\n"
        )


def main() -> int:
    try:
        with open(SUBMISSION_DATA) as f:
            data = normalize_data(json.load(f))
    except FileNotFoundError:
        print(f"No {SUBMISSION_DATA} found, nothing to approve")
        return 0

    if not data.get("services"):
        print("No services to approve")
        return 0

    raw_issue = os.environ.get("ISSUE_NUMBER") or data.get("issue_number")
    try:
        issue_number = int(raw_issue)
    except (TypeError, ValueError):
        error = ApprovalError("submission", f"ISSUE_NUMBER is not a number: {raw_issue!r}")
        _write_error(error)
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    today = datetime.now(UTC).strftime("%Y-%m-%d")

    try:
        db = connect()
        clouds = approve(db, data, issue_number=issue_number, today=today)
    except DbError as exc:
        error = ApprovalError("submission", str(exc))
        _write_error(error)
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    except ApprovalError as error:
        _write_error(error)
        print(f"ERROR: {error}", file=sys.stderr)
        return 1

    names = ", ".join(c.name.replace("\n", " ") for c in clouds)
    print(f"Approved {len(clouds)} service(s): {names}")
    _write_output("approved_names", names)
    return 0


if __name__ == "__main__":
    sys.exit(main())
