import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import approve_graduation as ag  # noqa: E402
import approve_submission as asub  # noqa: E402
import evaluate_graduation as eg  # noqa: E402
import evaluate_submission as es  # noqa: E402
import sweep as sw  # noqa: E402
from lib.db import apply_migrations, connect  # noqa: E402
from lib.intake_mode import server_mode_active  # noqa: E402

_MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


@pytest.fixture
def db(tmp_path):
    d = connect(f"file:{tmp_path}/t.db")
    apply_migrations(d, _MIGRATIONS)
    return d


def _publish(db, value):
    db.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES ('intake_runner', ?, 'now')"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (value,),
    )


def test_inactive_without_a_settings_row(db):
    assert server_mode_active(db) is False


def test_active_only_for_server(db):
    _publish(db, "server")
    assert server_mode_active(db) is True
    _publish(db, "actions")
    assert server_mode_active(db) is False


def test_inactive_when_the_table_does_not_exist_yet(db):
    db.execute("DROP TABLE settings")
    assert server_mode_active(db) is False


def _boom(*a, **k):
    raise AssertionError("the job did work although the server runs intake")


def test_every_job_exits_without_work_in_server_mode(db, monkeypatch):
    _publish(db, "server")
    db.execute(
        "INSERT INTO submissions (id, url, evaluated_at, status, status_changed_at)"
        " VALUES (1, 'https://a.example/', '2020-01-01T00:00:00Z', 'queued',"
        " '2020-01-01T00:00:00Z')"
    )
    for mod in (es, asub, eg, ag, sw):
        monkeypatch.setattr(mod, "connect", lambda *a, _db=db, **k: _db)
    monkeypatch.setenv("DATA_ENV", "production")
    monkeypatch.setattr(es, "evaluate_row", _boom)
    monkeypatch.setattr(asub, "approve_one", _boom)
    monkeypatch.setattr(eg, "evaluate_row", _boom)
    monkeypatch.setattr(ag, "approve_one", _boom)
    monkeypatch.setattr(sw, "sweep", _boom)

    assert es.main(["--id", "1"]) == 0
    assert asub.main(["--id", "1"]) == 0
    assert eg.main(["--id", "1"]) == 0
    assert ag.main(["--id", "1"]) == 0
    assert sw.main() == 0
    row = db.execute("SELECT status FROM submissions WHERE id = 1")[0]
    assert row["status"] == "queued"
