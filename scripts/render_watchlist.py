"""Regenerate the WATCHLIST.md table rows from the database.

Usage: python scripts/render_watchlist.py [WATCHLIST.md]

Only the rows under the `| Name |` header and its separator line are replaced;
the rest of the file is kept as it is. Prints `changed` or `unchanged`.
Exits non-zero on failure.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from lib.db import Db, DbError, connect  # noqa: E402
from lib.watchlist_repo import WatchlistRow, list_watchlist  # noqa: E402

DEFAULT_PATH = os.path.join(os.path.dirname(__file__), "..", "WATCHLIST.md")


def format_row(row: WatchlistRow) -> str:
    cells = (
        row.name,
        row.url,
        row.category,
        row.date_added,
        row.reason_not_qualifying,
        row.criteria_need,
        row.last_reviewed,
    )
    return "| " + " | ".join(cells) + " |"


def render_watchlist(db: Db, template: str) -> str:
    lines = template.split("\n")
    header = next((i for i, line in enumerate(lines) if line.startswith("| Name |")), None)
    if header is None:
        raise ValueError("watchlist table header '| Name |' not found")
    start = header + 2  # skip the header and separator rows
    end = start
    while end < len(lines) and lines[end].startswith("|"):
        end += 1
    rows = [format_row(r) for r in list_watchlist(db)]
    return "\n".join(lines[:start] + rows + lines[end:])


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_PATH
    try:
        with open(path, encoding="utf-8", newline="") as f:
            original = f.read()
        rendered = render_watchlist(connect(), original)
    except (DbError, OSError, ValueError) as exc:
        print(f"Render failed: {exc}", file=sys.stderr)
        return 1
    if rendered == original:
        print("unchanged")
        return 0
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(rendered)
    print("changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
