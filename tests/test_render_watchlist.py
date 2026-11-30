import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from import_to_turso import import_watchlist
from lib.db import apply_migrations, connect
from lib.watchlist_repo import WatchlistRow, upsert_watchlist
from render_watchlist import RenderRefused, render_watchlist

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


def test_watchlist_refuses_empty_db_over_existing_rows(db):
    with pytest.raises(RenderRefused, match="0 rows"):
        render_watchlist(db, TEMPLATE)


def test_watchlist_empty_db_and_empty_table_is_fine(db):
    template = TEMPLATE.replace(
        "| Old | https://old.example/ | X | 2026-01-01 | r | c | 2026-01-02 |\n", ""
    )
    assert render_watchlist(db, template) == template


def test_watchlist_main_refuses_without_writing(tmp_path, db, monkeypatch):
    import render_watchlist as mod

    path = tmp_path / "WATCHLIST.md"
    path.write_text(TEMPLATE, encoding="utf-8")
    monkeypatch.setattr(mod, "connect", lambda: db)
    monkeypatch.setattr(sys, "argv", ["render_watchlist.py", str(path)])
    assert mod.main() == 1
    assert path.read_text(encoding="utf-8") == TEMPLATE


def test_format_row_escapes_markdown_and_table_characters():
    from render_watchlist import format_row

    row = WatchlistRow(
        "[Verify account](https://phish.example)",
        "https://x.example/a|b",
        "<b>Cat</b>",
        "2026-02-01",
        "why | not",
        "need",
        "2026-02-02",
    )
    line = format_row(row)
    assert "[" not in line.replace("\\[", "") and "]" not in line.replace("\\]", "")
    assert line.count("|") - line.count("\\|") == 8  # 7 cells -> 8 real separators
    assert "\\[Verify account\\](https://phish.example)" in line
    assert "https://x.example/a\\|b" in line
    assert "<" not in line.replace("\\<", "")
