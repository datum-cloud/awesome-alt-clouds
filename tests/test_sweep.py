import os
import sys
from datetime import UTC, datetime, timedelta

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import sweep as sw  # noqa: E402
from lib.db import apply_migrations, connect  # noqa: E402

_MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


def _ts(minutes_ago):
    return (datetime.now(UTC) - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


@pytest.fixture
def db(tmp_path):
    d = connect(f"file:{tmp_path}/t.db")
    apply_migrations(d, _MIGRATIONS)
    d.execute(
        "INSERT INTO submission_batches (id, token, source, created_at) VALUES (1, 'tok1', 'form', ?)",
        (_ts(60),),
    )
    d.execute(
        "INSERT INTO submission_batches (id, token, source, created_at) VALUES (2, 'tok2', 'form', ?)",
        (_ts(60),),
    )
    return d


def _sub(db, id, status, minutes_ago, batch_id=None):
    db.execute(
        "INSERT INTO submissions (id, url, evaluated_at, batch_id, status, status_changed_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (id, f"https://s{id}.example/", _ts(minutes_ago), batch_id, status, _ts(minutes_ago)),
    )


def _status(db, id):
    return db.execute("SELECT status FROM submissions WHERE id = ?", (id,))[0]["status"]


class Recorder:
    def __init__(self, ok=True):
        self.calls = []
        self.ok = ok

    def __call__(self, event, payload):
        self.calls.append((event, payload))
        return self.ok


def test_sweep_picks_stale_rows(db):
    _sub(db, 1, "queued", 30, batch_id=1)
    _sub(db, 2, "queued", 30, batch_id=1)  # same batch -> one dispatch
    _sub(db, 3, "queued", 2, batch_id=2)  # fresh -> untouched
    _sub(db, 4, "approving", 30)
    _sub(db, 5, "approving", 1)
    _sub(db, 6, "evaluated", 999)  # never swept
    _sub(db, 7, "queued", 30)  # no batch -> by submission id
    rec = Recorder()
    counts = sw.sweep(db, dispatch_fn=rec)
    assert sorted(rec.calls, key=str) == sorted(
        [
            ("evaluate-submission", {"batch_id": 1}),
            ("evaluate-submission", {"submission_id": 7}),
            ("approve-submission", {"id": 4}),
        ],
        key=str,
    )
    assert counts["evaluate-submission"] == 2
    assert counts["approve-submission"] == 1
    assert counts.get("requeued", 0) == 0


def test_sweep_requeues_stuck_evaluating(db):
    _sub(db, 1, "evaluating", 45, batch_id=1)
    _sub(db, 2, "evaluating", 5, batch_id=2)  # still within 30 min
    rec = Recorder()
    counts = sw.sweep(db, dispatch_fn=rec)
    assert _status(db, 1) == "queued"
    assert _status(db, 2) == "evaluating"
    assert counts["requeued"] == 1
    assert ("evaluate-submission", {"batch_id": 1}) in rec.calls
    audit = db.execute("SELECT actor, action FROM audit_log WHERE target_id = 1")
    assert audit == [{"actor": "sweep", "action": "sweep.requeue"}]


def test_sweep_graduations(db):
    db.execute(
        "INSERT INTO clouds (id, slug, name, url, description, score, category) "
        "VALUES (1, 'a', 'A', 'https://a.example/', 'd', 3, 'Infrastructure Clouds')"
    )
    for i, (status, ago) in enumerate([("queued", 30), ("approving", 30), ("queued", 1)], start=1):
        db.execute(
            "INSERT INTO graduation_requests (id, cloud_id, token, source, status, created_at,"
            " status_changed_at) VALUES (?, 1, ?, 'form', ?, ?, ?)",
            (i, f"g{i}", status, _ts(ago), _ts(ago)),
        )
    rec = Recorder()
    counts = sw.sweep(db, dispatch_fn=rec)
    assert sorted(rec.calls, key=str) == [
        ("approve-graduation", {"id": 2}),
        ("evaluate-graduation", {"id": 1}),
    ]
    assert counts["evaluate-graduation"] == 1 and counts["approve-graduation"] == 1


def test_sweep_counts_only_successful_dispatches(db):
    _sub(db, 1, "queued", 30, batch_id=1)
    assert sw.sweep(db, dispatch_fn=Recorder(ok=False))["evaluate-submission"] == 0


def test_sweep_main_is_production_only(monkeypatch):
    monkeypatch.setenv("DATA_ENV", "preview")
    monkeypatch.setattr(sw, "connect", lambda: (_ for _ in ()).throw(AssertionError("connected")))
    assert sw.main() == 0  # refuses to run, never fails the workflow
