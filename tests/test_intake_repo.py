import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib.db import apply_migrations, connect
from lib.intake_repo import get_submission, stale_rows, transition
from lib.intake_status import can_transition

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


def _clean_env(monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)


@pytest.fixture
def db(tmp_path, monkeypatch):
    _clean_env(monkeypatch)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


def _insert(db, status="queued", changed="2026-01-01T00:00:00Z"):
    return db.execute(
        "INSERT INTO submissions (url, evaluated_at, status, status_changed_at)"
        " VALUES ('https://a.example/', 't', ?, ?) RETURNING id",
        (status, changed),
    )[0]["id"]


def test_migration_0002_maps_decision_to_status(tmp_path, monkeypatch):
    _clean_env(monkeypatch)
    path = tmp_path / "m.db"
    only_first = tmp_path / "mig"
    only_first.mkdir()
    (only_first / "0001_init.sql").write_text(open(f"{MIGRATIONS}/0001_init.sql").read())
    db = connect(f"file:{path}")
    apply_migrations(db, only_first)
    for i, d in enumerate(["pending", "approved", "rejected", "duplicate", "watchlisted"]):
        db.execute(
            "INSERT INTO submissions (issue_number, url, decision, evaluated_at)"
            " VALUES (?, ?, ?, 't')",
            (i, f"https://x{i}.example/", d),
        )
    assert apply_migrations(db, MIGRATIONS) == [
        "0002_intake",
        "0003_graduation_eval",
        "0004_settings",
        "0005_cloud_hidden",
    ]
    got = {
        r["decision"]: r["status"] for r in db.execute("SELECT decision, status FROM submissions")
    }
    assert got == {
        "pending": "evaluated",
        "approved": "approved",
        "rejected": "rejected",
        "duplicate": "duplicate",
        "watchlisted": "watchlisted",
    }


def test_transition_sets_status_and_fields(db):
    sid = _insert(db)
    assert transition(
        db,
        "submissions",
        sid,
        "queued",
        "failed",
        actor="bot:x",
        action="submission.fail",
        fields={"last_error": "boom"},
    )
    row = get_submission(db, sid)
    assert (row.status, row.last_error) == ("failed", "boom")
    assert row.status_changed_at != "2026-01-01T00:00:00Z"


def test_transition_cas_returns_false_when_status_moved(db):
    sid = _insert(db, status="evaluating")
    assert transition(db, "submissions", sid, "queued", "failed", actor="a", action="x") is False
    assert get_submission(db, sid).status == "evaluating"
    assert db.execute("SELECT COUNT(*) AS n FROM audit_log")[0]["n"] == 0


def test_transition_illegal_raises(db):
    sid = _insert(db, status="approved")
    with pytest.raises(ValueError):
        transition(db, "submissions", sid, "approved", "queued", actor="a", action="x")
    assert not can_transition("queued", "approved")
    assert can_transition("approving", "evaluated")


def test_transition_writes_audit_row(db):
    sid = _insert(db)
    transition(
        db, "submissions", sid, "queued", "evaluating", actor="bot:eval", action="submission.start"
    )
    [a] = db.execute("SELECT * FROM audit_log")
    assert (a["actor"], a["action"], a["target_type"], a["target_id"]) == (
        "bot:eval",
        "submission.start",
        "submission",
        sid,
    )
    p = json.loads(a["payload"])
    assert (p["from"], p["to"]) == ("queued", "evaluating")


def test_stale_rows_filters_by_age(db):
    old = _insert(db, "queued", "2000-01-01T00:00:00Z")
    _insert(db, "queued", "2999-01-01T00:00:00Z")
    _insert(db, "approved", "2000-01-01T00:00:00Z")
    assert stale_rows(db, "submissions", ("queued", "approving"), 10) == [old]


def test_transition_lookup_correct_for_back_to_back_rows(db):
    a, b = _insert(db), _insert(db, status="evaluating")
    assert transition(db, "submissions", a, "queued", "evaluating", actor="x", action="s.a")
    assert not transition(db, "submissions", b, "queued", "failed", actor="x", action="s.b")
    assert transition(db, "submissions", b, "evaluating", "evaluated", actor="x", action="s.c")
    assert db.execute("SELECT COUNT(*) AS n FROM audit_log")[0]["n"] == 2
