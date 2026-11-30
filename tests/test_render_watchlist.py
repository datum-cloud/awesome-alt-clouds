import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from import_to_turso import import_watchlist
from lib.db import apply_migrations, connect
from lib.watchlist_repo import WatchlistRow, upsert_watchlist
from render_watchlist import render_watchlist

ROOT = Path(__file__).resolve().parent.parent
WATCHLIST = ROOT / "WATCHLIST.md"
MIGRATIONS = str(ROOT / "db" / "migrations")


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


HEADER = (
    "| Name | URL | Likely Category | Date Added | Reason Not Qualifying |"
    " Criteria Needed | Last Reviewed |\n"
    "|------|-----|-----------------|------------|-----------------------|"
    "-----------------|---------------|"
)

TEMPLATE = """# Watchlist

Prose.

## Entries

{header}
| Old | https://old.example/ | X | 2026-01-01 | r | c | 2026-01-02 |

Trailing note.
""".replace("{header}", HEADER)


def test_watchlist_roundtrip_is_byte_identical(db):
    import_watchlist(db, WATCHLIST)
    original = WATCHLIST.read_text(encoding="utf-8")
    assert render_watchlist(db, original) == original


def test_watchlist_replaces_rows_and_keeps_surroundings(db):
    upsert_watchlist(
        db,
        WatchlistRow(
            "New", "https://new.example/", "Cat", "2026-02-01", "why", "need", "2026-02-02"
        ),
    )
    out = render_watchlist(db, TEMPLATE)
    assert "| New | https://new.example/ | Cat | 2026-02-01 | why | need | 2026-02-02 |\n" in out
    assert "Old" not in out
    assert out.startswith("# Watchlist\n\nProse.\n")
    assert out.endswith("\nTrailing note.\n")
    assert "|------|-----" in out


def test_watchlist_empty_db_leaves_header_only(db):
    out = render_watchlist(db, TEMPLATE)
    assert "https://old.example/" not in out
    assert "| Name |" in out
    assert out.endswith("\nTrailing note.\n")
