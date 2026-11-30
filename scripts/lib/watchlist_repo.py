"""Repository for the `watchlist` table (1-of-3-criteria candidates).

Rows are keyed on `url`; list order is insertion order (`id`). Database
failures propagate as `lib.db.DbError`.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from lib.db import Db

_COLUMNS = (
    "id, name, url, category, date_added, reason_not_qualifying, criteria_need, last_reviewed"
)


@dataclass
class WatchlistRow:
    name: str
    url: str
    category: str
    date_added: str
    reason_not_qualifying: str
    criteria_need: str
    last_reviewed: str
    id: int | None = None


def list_watchlist(db: Db) -> list[WatchlistRow]:
    rows = db.execute(f"SELECT {_COLUMNS} FROM watchlist ORDER BY id")
    return [WatchlistRow(**r) for r in rows]


def upsert_watchlist_stmt(row: WatchlistRow) -> tuple[str, Sequence]:
    """Statement for `upsert_watchlist`, to run inside a larger `Db.batch`."""
    return (
        "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying,"
        " criteria_need, last_reviewed) VALUES (?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT(url) DO UPDATE SET name = excluded.name, category = excluded.category,"
        " date_added = excluded.date_added,"
        " reason_not_qualifying = excluded.reason_not_qualifying,"
        " criteria_need = excluded.criteria_need, last_reviewed = excluded.last_reviewed",
        (
            row.name,
            row.url,
            row.category,
            row.date_added,
            row.reason_not_qualifying,
            row.criteria_need,
            row.last_reviewed,
        ),
    )


def upsert_watchlist(db: Db, row: WatchlistRow) -> None:
    """Insert, or update the existing row with the same url (keeping its id and
    therefore its position in the list)."""
    db.execute(*upsert_watchlist_stmt(row))


def remove_watchlist(db: Db, url: str) -> bool:
    """Delete the row with this url. Returns whether a row existed."""
    deleted = db.execute("DELETE FROM watchlist WHERE url = ? RETURNING id", (url,))
    return bool(deleted)
