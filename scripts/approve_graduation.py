#!/usr/bin/env python3
"""Graduate a service out of the Emerging & Unverified state, in the database.

Reads graduation_data.json (written by evaluate_graduation.py) and clears the
cloud's `unverified` flag, refreshing its score and tags and moving it to the
target category (usually the one it already sits in). The README is re-rendered
from the database afterwards by the sync-readme workflow.

Like approve_submission.py this is NOT fail-open: a failed write exits 1 after
writing `approval_error.md` for the workflow to post as an issue comment.

On success it appends `graduated_name=<name>` to $GITHUB_OUTPUT (when set).
Re-running after a successful graduation is a no-op success.
"""

import dataclasses
import json
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from lib.clouds_repo import CloudRow, get_cloud, update_cloud  # noqa: E402
from lib.db import Db, DbError, connect  # noqa: E402

DATA_FILE = "graduation_data.json"
ERROR_FILE = "approval_error.md"


class WrittenButUnreadable(Exception):
    """The graduation was committed, but reading the row back failed."""


def approve_graduation(
    db: Db, *, name: str, score: int, tags: list[str], category: str | None
) -> CloudRow:
    """Clear the unverified flag of the cloud called `name` and refresh its score and
    tags; `category=None` keeps the current category.

    Raises ValueError if there is no such cloud, it is not unverified, or the new
    values are invalid (the database is left untouched). DbError propagates.
    A failure to read the row back after the write raises WrittenButUnreadable.
    """
    cloud = get_cloud(db, name=name)
    if cloud is None:
        raise ValueError(f"no cloud named {name!r}")
    if not cloud.unverified:
        raise ValueError(f"{cloud.name!r} is not flagged Emerging & Unverified")
    updated = dataclasses.replace(
        cloud,
        unverified=False,
        score=score,
        tags=tuple(tags),
        category=category or cloud.category,
    )
    update_cloud(db, updated)
    try:
        row = get_cloud(db, name=name)
    except DbError as exc:
        raise WrittenButUnreadable(str(exc)) from exc
    if row is None:
        raise WrittenButUnreadable(f"no cloud named {name!r} after the update")
    return row


def _write_output(key: str, value: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT", "")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")
    else:
        print(f"GITHUB_OUTPUT not set; {key}={value}")


def _fail(name: str, reason: str, *, written: bool = False) -> int:
    if written:
        outcome = (
            "The graduation **was written** to the database, but reading it back "
            "failed. Check the entry; running `/approve-graduation` again is safe "
            "(a re-run after a successful graduation does nothing).\n"
        )
    else:
        outcome = (
            "Nothing was written to the database. Fix the problem and run "
            "`/approve-graduation` again.\n"
        )
    with open(ERROR_FILE, "w", encoding="utf-8") as f:
        f.write(f"## Graduation failed\n\nCould not graduate **{name}**: {reason}\n\n{outcome}")
    print(f"ERROR: {name}: {reason}", file=sys.stderr)
    return 1


def main() -> int:
    try:
        with open(DATA_FILE) as f:
            data = json.load(f)
    except FileNotFoundError:
        print(f"No {DATA_FILE} found, nothing to graduate")
        return 0
    except (OSError, ValueError) as exc:
        return _fail("(unknown)", f"could not read {DATA_FILE}: {exc}")

    name = "(unknown)"
    try:
        if not isinstance(data, dict):
            raise ValueError(f"{DATA_FILE} must hold a JSON object")
        if not data.get("name"):
            raise ValueError(f"{DATA_FILE} has no name")
        name = str(data["name"])
        score = int(data["score"])
        tags = list(data.get("tags") or [])
        category = data.get("new_category")
        db = connect()
        current = get_cloud(db, name=name)
        if current is not None and not current.unverified:
            # Already graduated (a workflow re-run): nothing left to do.
            print(f"{name} is already graduated, nothing to do")
            _write_output("graduated_name", current.name)
            return 0
        cloud = approve_graduation(db, name=name, score=score, tags=tags, category=category)
    except WrittenButUnreadable as exc:
        return _fail(name, str(exc), written=True)
    except (ValueError, TypeError, DbError, KeyError) as exc:
        return _fail(name, str(exc))

    print(f"Graduated {cloud.name} ({cloud.category}, {cloud.score}/3)")
    _write_output("graduated_name", cloud.name.replace("\n", " "))
    return 0


if __name__ == "__main__":
    sys.exit(main())
