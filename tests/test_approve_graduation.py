import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import approve_graduation as ag
from lib.clouds_repo import CloudRow, get_cloud, insert_cloud
from lib.db import DbError, apply_migrations, connect
from lib.intake_repo import get_graduation
from lib.taxonomy import SERVICE, WORKLOAD

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))

SUGGESTED = {
    "name": "Turbopuffer",
    "description": "Fast serverless vector database.",
    "category": WORKLOAD,
    "tags": ["vector", "open-source"],
}


@pytest.fixture
def db_url(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    url = f"file:{tmp_path}/t.db"
    apply_migrations(connect(url), MIGRATIONS)
    return url


@pytest.fixture
def db(db_url):
    conn = connect(db_url)
    insert_cloud(
        conn,
        CloudRow(
            name="Turbopuffer",
            url="https://turbopuffer.com/",
            description="Vector database.",
            score=2,
            category=WORKLOAD,
            unverified=True,
            tags=("vector",),
            date_added="2026-01-01",
        ),
    )
    return conn


_n = [0]


def _row(
    db,
    *,
    status="approving",
    score=3,
    target=WORKLOAD,
    suggested=None,
    criteria=None,
    cloud="Turbopuffer",
):
    _n[0] += 1
    cloud_id = get_cloud(db, name=cloud).id
    return db.execute(
        "INSERT INTO graduation_requests (cloud_id, token, source, status, score, criteria,"
        " suggested, target_category, created_at, status_changed_at)"
        " VALUES (?, ?, 'form', ?, ?, ?, ?, ?, '2026-11-25T00:00:00Z', '2026-11-25T00:00:00Z')"
        " RETURNING id",
        (
            cloud_id,
            f"tok-{_n[0]}",
            status,
            score,
            json.dumps(criteria if criteria is not None else {"pricing": True}),
            json.dumps(SUGGESTED if suggested is None else suggested),
            target,
        ),
    )[0]["id"]


def _audit(db, gid):
    return db.execute(
        "SELECT actor, action, payload FROM audit_log WHERE target_type = 'graduation'"
        " AND target_id = ? ORDER BY id",
        (gid,),
    )


def test_approve_graduation_by_id_uses_target_category(db):
    gid = _row(db, target=SERVICE, suggested={**SUGGESTED, "tags": ["vector", "gpu"]})
    before = get_cloud(db, name="Turbopuffer")

    assert ag.approve_one(db, gid) == "approved"

    got = get_cloud(db, name="Turbopuffer")
    assert got.unverified is False
    assert got.category == SERVICE  # the row's target_category, not the cloud's current one
    assert got.score == 3
    assert got.tags == ("gpu",)  # workload tag dropped for the final category
    assert (got.slug, got.name, got.description, got.date_added) == (
        before.slug,
        before.name,
        before.description,
        before.date_added,
    )
    row = get_graduation(db, gid)
    assert row.status == "approved" and row.last_error is None
    [entry] = _audit(db, gid)
    assert entry["action"] == "graduation.approved"
    assert entry["actor"].startswith("bot:")
    assert json.loads(entry["payload"])["to"] == "approved"


def test_approve_without_target_keeps_current_category(db):
    gid = _row(db, target=None, score=2)
    assert ag.approve_one(db, gid) == "approved"
    got = get_cloud(db, name="Turbopuffer")
    assert got.category == WORKLOAD and got.score == 2 and got.unverified is False


def test_approve_twice_is_one_change(db):
    gid = _row(db)
    assert ag.approve_one(db, gid) == "approved"
    updated = db.execute("SELECT updated_at FROM clouds")[0]["updated_at"]
    assert ag.approve_one(db, gid) == "already-approved"
    assert db.execute("SELECT updated_at FROM clouds")[0]["updated_at"] == updated
    assert len(_audit(db, gid)) == 1


@pytest.mark.parametrize("status", ["queued", "evaluating", "evaluated", "rejected", "failed"])
def test_approve_refuses_row_not_in_approving(db, status):
    gid = _row(db, status=status)
    assert ag.approve_one(db, gid) == "refused"
    assert get_cloud(db, name="Turbopuffer").unverified is True
    assert get_graduation(db, gid).status == status
    assert _audit(db, gid) == []


def test_unknown_id_is_refused(db):
    assert ag.approve_one(db, 999) == "refused"


@pytest.mark.parametrize(
    "kwargs",
    [
        {"score": 1},
        {"score": None},
        {"score": 5},
        {"target": "Nope Clouds"},
        {"suggested": {**SUGGESTED, "tags": ["not-a-tag"]}},
    ],
)
def test_invalid_row_values_return_to_evaluated(db, kwargs):
    gid = _row(db, **kwargs)
    assert ag.approve_one(db, gid) == "failed"
    row = get_graduation(db, gid)
    assert row.status == "evaluated" and row.last_error
    assert get_cloud(db, name="Turbopuffer").unverified is True


@pytest.mark.parametrize(
    "column,blob",
    [("criteria", "[1]"), ("criteria", '"x"'), ("suggested", "[]"), ("suggested", "{oops")],
)
def test_non_dict_blobs_fail_and_return_to_evaluated(db, column, blob):
    gid = _row(db)
    db.execute(f"UPDATE graduation_requests SET {column} = ? WHERE id = ?", (blob, gid))
    assert ag.approve_one(db, gid) == "failed"
    row = db.execute("SELECT status, last_error FROM graduation_requests WHERE id = ?", (gid,))[0]
    assert row["status"] == "evaluated" and row["last_error"]
    assert get_cloud(db, name="Turbopuffer").unverified is True


def test_already_verified_cloud_returns_to_evaluated(db):
    gid = _row(db)
    db.execute("UPDATE clouds SET unverified = 0")
    assert ag.approve_one(db, gid) == "failed"
    assert "not flagged" in get_graduation(db, gid).last_error


def test_unexpected_exception_returns_to_evaluated(db, monkeypatch):
    gid = _row(db)
    monkeypatch.setattr(ag, "graduate_cloud_stmts", lambda *a, **k: 1 / 0)
    assert ag.approve_one(db, gid) == "failed"
    assert get_graduation(db, gid).status == "evaluated"


def test_transient_db_error_during_validation_returns_to_evaluated(db, monkeypatch):
    gid = _row(db)

    def flaky(*a, **k):
        raise DbError("transient")

    monkeypatch.setattr(ag, "cloud_by_id", flaky)
    assert ag.approve_one(db, gid) == "failed"
    assert "transient" in get_graduation(db, gid).last_error


def test_cas_lost_mid_batch_rolls_back_everything_and_dispatches_nothing(db, db_url, monkeypatch):
    gid = _row(db)
    sent = []
    monkeypatch.setattr(ag, "_dispatch_data_changed", lambda: sent.append(1))
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    real = ag.graduate_cloud_stmts

    def stmts(*a, **k):
        # Another actor moves the row out of `approving` between the pre-check and the batch.
        db.execute("UPDATE graduation_requests SET status = 'evaluated' WHERE id = ?", (gid,))
        return real(*a, **k)

    monkeypatch.setattr(ag, "graduate_cloud_stmts", stmts)

    assert ag.main(["--id", str(gid)]) == 1
    assert sent == []
    cloud = get_cloud(db, name="Turbopuffer")
    assert cloud.unverified is True and cloud.tags == ("vector",)  # cloud untouched
    assert get_graduation(db, gid).status == "evaluated"
    assert _audit(db, gid) == []


def test_main_dispatches_data_changed_once(db, db_url, monkeypatch):
    gid = _row(db)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    sent = []
    monkeypatch.setattr(ag, "_dispatch_data_changed", lambda: sent.append(1))
    assert ag.main(["--id", str(gid)]) == 0
    assert ag.main(["--id", str(gid)]) == 0  # no-op, no second dispatch
    assert sent == [1]


def test_main_failure_and_refusal_return_one_without_dispatch(db, db_url, monkeypatch):
    bad = _row(db, score=1)
    refused = _row(db, status="evaluated")
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.setattr(ag, "_dispatch_data_changed", lambda: pytest.fail("must not dispatch"))
    assert ag.main(["--id", str(bad)]) == 1
    assert ag.main(["--id", str(refused)]) == 1


def test_main_unreachable_db_fails_loudly(monkeypatch):
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    assert ag.main(["--id", "1"]) == 1


def test_dispatch_data_changed_production_only(monkeypatch):
    monkeypatch.setenv("DATA_ENV", "preview")
    monkeypatch.setattr(ag, "dispatch", lambda *a, **k: pytest.fail("preview must not dispatch"))
    ag._dispatch_data_changed()

    monkeypatch.setenv("DATA_ENV", "production")
    calls = []
    monkeypatch.setattr(ag, "dispatch", lambda ev, payload, target: calls.append((ev, target.env)))
    ag._dispatch_data_changed()
    assert calls == [("data-changed", "production")]


def test_empty_suggested_tags_keep_the_existing_tags(db):
    gid = _row(db, suggested={**SUGGESTED, "tags": []})
    assert ag.approve_one(db, gid) == "approved"
    assert get_cloud(db, name="Turbopuffer").tags == ("vector",)


def test_empty_tags_on_a_category_change_keep_only_valid_existing_tags(db):
    db.execute("UPDATE cloud_tags SET tag = 'gpu' WHERE tag = 'vector'")
    gid = _row(db, target=SERVICE, suggested={**SUGGESTED, "tags": []})
    assert ag.approve_one(db, gid) == "approved"
    assert get_cloud(db, name="Turbopuffer").tags == ("gpu",)


def test_second_request_for_an_already_graduated_cloud_changes_nothing(db):
    first = _row(db)
    second = _row(db, target=SERVICE, score=2)
    assert ag.approve_one(db, first) == "approved"
    after = get_cloud(db, name="Turbopuffer")

    assert ag.approve_one(db, second) == "failed"  # clean failure, nothing applied

    assert get_cloud(db, name="Turbopuffer") == after
    row = get_graduation(db, second)
    assert row.status == "evaluated" and "not flagged" in row.last_error


def test_batch_aborts_when_the_cloud_was_graduated_after_the_precheck(db, monkeypatch):
    gid = _row(db, target=SERVICE, score=2)
    real = ag.graduate_cloud_stmts
    cid = get_cloud(db, name="Turbopuffer").id

    def stmts(*a, **k):
        # Someone else graduates the cloud between the pre-check and the batch.
        db.execute("UPDATE clouds SET unverified = 0, score = 3 WHERE id = ?", (cid,))
        return real(*a, **k)

    monkeypatch.setattr(ag, "graduate_cloud_stmts", stmts)
    assert ag.approve_one(db, gid) == "failed"
    cloud = get_cloud(db, name="Turbopuffer")
    assert (cloud.category, cloud.score, cloud.tags) == (WORKLOAD, 3, ("vector",))
    assert get_graduation(db, gid).status == "evaluated"
    assert all(e["action"] != "graduation.approved" for e in _audit(db, gid))


def test_graduation_leaves_other_columns_alone(db):
    before = get_cloud(db, name="Turbopuffer")
    gid = _row(db)
    assert ag.approve_one(db, gid) == "approved"
    got = get_cloud(db, name="Turbopuffer")
    assert (got.name, got.url, got.description, got.date_added, got.slug) == (
        before.name,
        before.url,
        before.description,
        before.date_added,
        before.slug,
    )
