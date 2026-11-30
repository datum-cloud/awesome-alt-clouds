"""Which database a dispatched job may touch. The ONLY place that decides.

A `repository_dispatch` payload carries `target` ("production" | "preview") and, for
previews, `db`. `resolve_target` fails closed:

* `target: "production"` -> `alt-clouds`; any `db` is ignored.
* `target: "preview"`    -> `db` must match `^alt-clouds-pv-[a-z0-9-]{1,40}$`.
* anything else          -> ValueError.

Standalone CLI (run by `.github/actions/resolve-db`): reads `TARGET` and `DB` from the
environment, never from shell interpolation, and appends `env=` / `db=` to $GITHUB_OUTPUT.
Stdlib only, so it can run before `pip install`.
"""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from typing import Literal

PRODUCTION_DB = "alt-clouds"
_PREVIEW_DB = re.compile(r"alt-clouds-pv-[a-z0-9-]{1,40}")  # used with fullmatch: no trailing "\n"


@dataclass(frozen=True)
class Target:
    env: Literal["production", "preview"]
    db_name: str


def resolve_target(payload: dict) -> Target:
    if not isinstance(payload, dict):
        raise ValueError("payload must be a dict")
    kind = payload.get("target")
    if kind == "production":
        return Target("production", PRODUCTION_DB)
    if kind == "preview":
        db = payload.get("db")
        if not isinstance(db, str) or not _PREVIEW_DB.fullmatch(db):
            raise ValueError("preview target requires db matching ^alt-clouds-pv-[a-z0-9-]{1,40}$")
        return Target("preview", db)
    raise ValueError(f"unknown target {kind!r}")


def emits_data_changed(target: Target) -> bool:
    """README/WATCHLIST mirror production only: previews never send `data-changed`."""
    return target.env == "production"


def main() -> int:
    payload = {"target": os.environ.get("TARGET"), "db": os.environ.get("DB")}
    try:
        target = resolve_target(payload)
    except ValueError as exc:
        print(f"::error::refusing dispatch target: {exc}", file=sys.stderr)
        return 1
    line = f"env={target.env}\ndb={target.db_name}\n"
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(line)
    else:
        sys.stdout.write(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
