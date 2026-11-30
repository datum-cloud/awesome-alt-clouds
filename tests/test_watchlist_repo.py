import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib.db import apply_migrations, connect
from lib.taxonomy import INFRASTRUCTURE, WORKLOAD
from lib.watchlist_repo import WatchlistRow, list_watchlist, remove_watchlist, upsert_watchlist

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


def _row(name="Acme", url="https://acme.example/", **kw):
    defaults = dict(
        category=INFRASTRUCTURE,
        date_added="2026-01-02",
        reason_not_qualifying="No public pricing.",
        criteria_need="Pricing page",
        last_reviewed="2026-02-03",
    )
    defaults.update(kw)
    return WatchlistRow(name=name, url=url, **defaults)


def test_watchlist_upsert_keyed_on_url(db):
    upsert_watchlist(db, _row())
    upsert_watchlist(
        db,
        _row(
            name="Acme Renamed", category=WORKLOAD, criteria_need="SLA", last_reviewed="2026-03-01"
        ),
    )

    rows = list_watchlist(db)
    assert len(rows) == 1
    assert rows[0].name == "Acme Renamed"
    assert rows[0].category == WORKLOAD
    assert rows[0].criteria_need == "SLA"
    assert rows[0].last_reviewed == "2026-03-01"
    assert rows[0].date_added == "2026-01-02"
    assert rows[0].id is not None


def test_watchlist_preserves_order(db):
    upsert_watchlist(db, _row(name="Zeta", url="https://zeta.example/"))
    upsert_watchlist(db, _row(name="Alpha", url="https://alpha.example/"))
    upsert_watchlist(db, _row(name="Mid", url="https://mid.example/"))
    # Updating an existing row must not move it.
    upsert_watchlist(db, _row(name="Zeta 2", url="https://zeta.example/"))

    assert [r.name for r in list_watchlist(db)] == ["Zeta 2", "Alpha", "Mid"]


def test_remove_watchlist(db):
    upsert_watchlist(db, _row())
    assert remove_watchlist(db, "https://acme.example/") is True
    assert remove_watchlist(db, "https://acme.example/") is False
    assert list_watchlist(db) == []
