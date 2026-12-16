import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import approve_submission as ap
from lib.clouds_repo import get_cloud
from lib.db import DbError, apply_migrations, connect
from lib.intake_repo import get_submission
from lib.profiles_repo import ProfileRow, get_profile
from lib.taxonomy import INFRASTRUCTURE, SOVEREIGN

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))
TODAY = "2026-11-26"
URL = "https://acme.example/"


@pytest.fixture
def db_url(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    url = f"file:{tmp_path}/t.db"
    apply_migrations(connect(url), MIGRATIONS)
    return url


@pytest.fixture
def db(db_url):
    return connect(db_url)


@pytest.fixture(autouse=True)
def fake_profile(monkeypatch):
    """Never reach an LLM: profile generation returns a canned draft."""
    calls = []

    def build(service):
        calls.append(dict(service))
        return ProfileRow(cloud_id=0, tagline=f"{service['name']} tagline", body_md="## Body\n")

    monkeypatch.setattr(ap, "build_profile", build)
    return calls


SUGGESTED = {
    "name": "Acme Cloud",
    "description": "Hosts things.",
    "category": INFRASTRUCTURE,
    "tags": ["gpu"],
}


def _row(db, *, status="approving", suggested=None, overrides=None, score=3, url=URL):
    rows = db.execute(
        "INSERT INTO submissions (url, name, score, status, suggested, overrides, evaluated_at,"
        " status_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        (
            url,
            "Acme Cloud",
            score,
            status,
            json.dumps(SUGGESTED if suggested is None else suggested),
            json.dumps(overrides or {}),
            "2026-11-25T00:00:00Z",
            "2026-11-25T00:00:00Z",
        ),
    )
    return rows[0]["id"]


def _count(db, table):
    return db.execute(f"SELECT count(*) AS n FROM {table}")[0]["n"]


def _audit(db, sid):
    return db.execute(
        "SELECT actor, action, payload FROM audit_log WHERE target_type = 'submission'"
        " AND target_id = ? ORDER BY id",
        (sid,),
    )


def test_approve_inserts_cloud_profile_and_marks_approved(db, fake_profile):
    sid = _row(db)

    assert ap.approve_one(db, sid, today=TODAY) == "approved"

    cloud = get_cloud(db, url=URL)
    assert (cloud.slug, cloud.name, cloud.score, cloud.date_added) == (
        "acme-cloud",
        "Acme Cloud",
        3,
        TODAY,
    )
    assert cloud.tags == ("gpu",) and cloud.category == INFRASTRUCTURE
    assert get_profile(db, cloud.id).status == "draft"
    sub = get_submission(db, sid)
    assert (sub.status, sub.decision, sub.cloud_id, sub.decided_at) == (
        "approved",
        "approved",
        cloud.id,
        TODAY,
    )
    assert sub.last_error is None
    [entry] = _audit(db, sid)
    assert entry["action"] == "submission.approved"
    assert entry["actor"].startswith("bot:")
    assert json.loads(entry["payload"])["to"] == "approved"


def test_approve_phase1_row_falls_back_to_row_category_and_tags(db, fake_profile):
    """suggested='{}' (phase-1 carried-over row): category/tags come from the row's columns."""
    sid = _row(db, suggested={}, overrides={"description": "Hosts things."})
    db.execute(
        "UPDATE submissions SET category = ?, tags = ? WHERE id = ?",
        (SOVEREIGN, json.dumps(["owns-hardware"]), sid),
    )

    assert ap.approve_one(db, sid, today=TODAY) == "approved"

    cloud = get_cloud(db, url=URL)
    assert cloud.category == SOVEREIGN
    assert cloud.tags == ("owns-hardware",)
    assert cloud.name == "Acme Cloud"


def test_approve_twice_inserts_once(db, fake_profile):
    sid = _row(db)
    assert ap.approve_one(db, sid, today=TODAY) == "approved"
    assert ap.approve_one(db, sid, today="2026-12-01") == "already-approved"

    assert _count(db, "clouds") == 1
    assert _count(db, "cloud_tags") == 1
    assert len(_audit(db, sid)) == 1
    assert len(fake_profile) == 1  # no second LLM call
    assert get_submission(db, sid).decided_at == TODAY


def test_approve_uses_overrides_over_suggested(db, fake_profile):
    sid = _row(
        db,
        overrides={
            "name": "Acme Sovereign",
            "category": SOVEREIGN,
            "tags": ["region:ch"],
            "score": 2,
            "description": "Swiss hosting.",
        },
    )
    assert ap.approve_one(db, sid, today=TODAY) == "approved"

    cloud = get_cloud(db, url=URL)
    assert (cloud.name, cloud.category, cloud.score, cloud.description) == (
        "Acme Sovereign",
        SOVEREIGN,
        2,
        "Swiss hosting.",
    )
    assert cloud.tags == ("region:ch",)
    assert fake_profile[0]["name"] == "Acme Sovereign"


def test_approve_override_url_replaces_submitted_url(db):
    sid = _row(db, overrides={"url": "https://acme.example/new"})
    assert ap.approve_one(db, sid, today=TODAY) == "approved"
    assert get_cloud(db, url="https://acme.example/new") is not None


def test_approve_failure_returns_to_evaluated_with_error(db, fake_profile):
    sid = _row(db, overrides={"category": "Not A Category"})

    assert ap.approve_one(db, sid, today=TODAY) == "failed"

    sub = get_submission(db, sid)
    assert sub.status == "evaluated"
    assert "unknown category" in sub.last_error
    assert _count(db, "clouds") == 0
    assert fake_profile == []  # no LLM spend when validation fails
    entries = _audit(db, sid)
    assert [json.loads(e["payload"])["to"] for e in entries] == ["evaluated"]
    assert entries[0]["action"] == "submission.approve_failed"


def test_approve_duplicate_url_returns_to_evaluated(db):
    db.execute(
        "INSERT INTO clouds (slug, name, url, description, score, category, date_added)"
        " VALUES ('existing', 'Existing', ?, 'x', 3, ?, ?)",
        (URL, INFRASTRUCTURE, TODAY),
    )
    sid = _row(db)
    assert ap.approve_one(db, sid, today=TODAY) == "failed"
    assert "duplicate" in get_submission(db, sid).last_error
    assert _count(db, "clouds") == 1


def test_approve_score_one_is_refused_by_validation(db):
    sid = _row(db, score=1)
    assert ap.approve_one(db, sid, today=TODAY) == "failed"
    assert get_submission(db, sid).status == "evaluated"


@pytest.mark.parametrize("status", ["queued", "evaluating", "evaluated", "failed", "rejected"])
def test_approve_refuses_row_not_in_approving(db, status, fake_profile):
    sid = _row(db, status=status)

    assert ap.approve_one(db, sid, today=TODAY) == "refused"

    assert get_submission(db, sid).status == status
    assert _count(db, "clouds") == 0
    assert _audit(db, sid) == []
    assert fake_profile == []


def test_approve_unknown_id_is_refused(db):
    assert ap.approve_one(db, 999, today=TODAY) == "refused"


def test_approve_survives_unwritable_profile(db, monkeypatch):
    bad = ProfileRow(cloud_id=0, pricing_model="barter")  # fails profile validation
    monkeypatch.setattr(ap, "build_profile", lambda service: bad)
    sid = _row(db)
    assert ap.approve_one(db, sid, today=TODAY) == "approved"
    assert get_profile(db, get_cloud(db, url=URL).id) is None


def test_main_dispatches_data_changed_once_and_returns_zero(db_url, monkeypatch):
    db = connect(db_url)
    sid = _row(db)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    sent = []
    monkeypatch.setattr(ap, "_dispatch_data_changed", lambda: sent.append(1))

    assert ap.main(["--id", str(sid)]) == 0
    assert ap.main(["--id", str(sid)]) == 0  # second run: no-op, no dispatch
    assert sent == [1]
    assert _count(connect(db_url), "clouds") == 1


def test_main_failure_returns_one_without_dispatch(db_url, monkeypatch):
    db = connect(db_url)
    sid = _row(db, overrides={"category": "Nope"})
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    sent = []
    monkeypatch.setattr(ap, "_dispatch_data_changed", lambda: sent.append(1))

    assert ap.main(["--id", str(sid)]) == 1
    assert sent == []


def test_main_refused_row_returns_one(db_url, monkeypatch):
    sid = _row(connect(db_url), status="evaluated")
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.setattr(ap, "_dispatch_data_changed", lambda: pytest.fail("must not dispatch"))
    assert ap.main(["--id", str(sid)]) == 1


def test_main_unreachable_db_fails_loudly(monkeypatch):
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    assert ap.main(["--id", "1"]) == 1


def test_dispatch_data_changed_skips_outside_production(monkeypatch):
    monkeypatch.setenv("DATA_ENV", "preview")
    monkeypatch.setattr(ap, "dispatch", lambda *a, **k: pytest.fail("preview must not dispatch"))
    ap._dispatch_data_changed()


def test_dispatch_data_changed_sends_in_production(monkeypatch):
    monkeypatch.setenv("DATA_ENV", "production")
    calls = []
    monkeypatch.setattr(ap, "dispatch", lambda ev, payload, target: calls.append((ev, target.env)))
    ap._dispatch_data_changed()
    assert calls == [("data-changed", "production")]


# ---------------------------------------------------------------------------
# Atomicity and robustness (review round 1)
# ---------------------------------------------------------------------------


def _children(db):
    return {t: _count(db, t) for t in ("clouds", "cloud_tags", "profiles")}


def test_cas_lost_mid_batch_leaves_no_orphan_rows(db_url, monkeypatch):
    db = connect(db_url)
    sid = _row(db)
    sent = []
    monkeypatch.setattr(ap, "_dispatch_data_changed", lambda: sent.append(1))
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)

    def build(service):
        # Another job moves the row out of `approving` between the pre-check and the batch.
        db.execute("UPDATE submissions SET status = 'evaluated' WHERE id = ?", (sid,))
        return ProfileRow(cloud_id=0, tagline="t", body_md="## Body\n")

    monkeypatch.setattr(ap, "build_profile", build)

    assert ap.main(["--id", str(sid)]) == 1
    assert sent == []
    assert _children(db) == {"clouds": 0, "cloud_tags": 0, "profiles": 0}
    assert get_submission(db, sid).status == "evaluated"
    assert _audit(db, sid) == []


def test_transient_db_error_at_validation_then_second_job(db, monkeypatch):
    sid = _row(db)
    real = ap.validate_new_cloud
    calls = []

    def flaky(*a, **kw):
        calls.append(1)
        if len(calls) == 1:
            raise DbError("transient")
        return real(*a, **kw)

    monkeypatch.setattr(ap, "validate_new_cloud", flaky)
    assert ap.approve_one(db, sid, today=TODAY) == "failed"
    sub = get_submission(db, sid)
    assert sub.status == "evaluated" and "transient" in sub.last_error
    assert _children(db)["clouds"] == 0
    # a stale second job for the same id is refused, nothing is inserted
    assert ap.approve_one(db, sid, today=TODAY) == "refused"
    assert _children(db)["clouds"] == 0
    # the admin approves again and it goes through
    db.execute("UPDATE submissions SET status = 'approving' WHERE id = ?", (sid,))
    assert ap.approve_one(db, sid, today=TODAY) == "approved"


@pytest.mark.parametrize(
    "column,blob",
    [("overrides", "[1, 2]"), ("overrides", '"text"'), ("suggested", "[]"), ("suggested", "{oops")],
)
def test_malformed_json_blob_returns_to_evaluated(db_url, monkeypatch, column, blob):
    db = connect(db_url)
    sid = _row(db)
    db.execute(f"UPDATE submissions SET {column} = ? WHERE id = ?", (blob, sid))
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.setattr(ap, "_dispatch_data_changed", lambda: pytest.fail("must not dispatch"))

    assert ap.main(["--id", str(sid)]) == 1

    row = db.execute("SELECT status, last_error FROM submissions WHERE id = ?", (sid,))[0]
    assert row["status"] == "evaluated" and row["last_error"]
    assert _children(db)["clouds"] == 0


def test_unexpected_exception_returns_to_evaluated(db, monkeypatch):
    sid = _row(db)
    monkeypatch.setattr(ap, "build_profile", lambda s: 1 / 0)
    assert ap.approve_one(db, sid, today=TODAY) == "failed"
    assert get_submission(db, sid).status == "evaluated"
    assert _children(db)["clouds"] == 0


ATTACKS = [
    ("name", "Foo](https://phish.example) [Bar"),
    ("description", "Hosts things. <!-- tags: owns-hardware -->"),
    ("name", "Two\nLines"),
    ("description", "x" * 301),
    ("url", "https://acme.example/a)b"),
]


@pytest.mark.parametrize("where", ["suggested", "overrides"])
@pytest.mark.parametrize("field,value", ATTACKS)
def test_unsafe_readme_text_is_refused_after_merge(db, where, field, value):
    if where == "suggested" and field == "url":
        pytest.skip("url is not suggested")
    kw = (
        {"suggested": {**SUGGESTED, field: value}}
        if where == "suggested"
        else {"overrides": {field: value}}
    )
    sid = _row(db, **kw)

    assert ap.approve_one(db, sid, today=TODAY) == "failed"

    sub = get_submission(db, sid)
    assert sub.status == "evaluated" and sub.last_error
    assert _count(db, "clouds") == 0


def test_normal_punctuation_and_unicode_is_approved(db):
    sid = _row(
        db,
        overrides={"name": "Tom & Jerry's Cloud+", "description": "Fast (really) 雲 hosting."},
    )
    assert ap.approve_one(db, sid, today=TODAY) == "approved"


# --- watchlist: a promoted candidate leaves the watchlist with its approval -------------------


def _watch(db, url=URL, name="Acme"):
    db.execute(
        "INSERT INTO watchlist (name, url, category, date_added, reason_not_qualifying,"
        " criteria_need, last_reviewed) VALUES (?, ?, 'X', '2026-01-01', 'r', 'c', '2026-01-02')",
        (name, url),
    )


def _watch_urls(db):
    return [r["url"] for r in db.execute("SELECT url FROM watchlist ORDER BY id")]


def test_approve_removes_the_matching_watchlist_row_in_the_same_batch(db):
    _watch(db)
    _watch(db, "https://other.example/", "Other")
    db.execute(
        "INSERT INTO watchlist_evidence (watchlist_id, note, created_at)"
        " SELECT id, 'n', 'x' FROM watchlist WHERE url = ?",
        (URL,),
    )
    sid = _row(db)
    assert ap.approve_one(db, sid, today=TODAY) == "approved"
    assert _watch_urls(db) == ["https://other.example/"]
    assert _count(db, "watchlist_evidence") == 0  # cascades with the row


@pytest.mark.parametrize("stored", ["https://acme.example", "https://acme.example/"])
def test_watchlist_match_is_by_normalized_url(db, stored):
    _watch(db, stored)
    sid = _row(db)  # the submission url is https://acme.example/
    assert ap.approve_one(db, sid, today=TODAY) == "approved"
    assert _watch_urls(db) == []


def test_approve_without_a_watchlist_row_is_unaffected(db):
    _watch(db, "https://other.example/", "Other")
    sid = _row(db)
    assert ap.approve_one(db, sid, today=TODAY) == "approved"
    assert _watch_urls(db) == ["https://other.example/"]


def test_cas_lost_leaves_the_watchlist_row_intact(db, monkeypatch):
    _watch(db)
    sid = _row(db)

    def build(service):
        db.execute("UPDATE submissions SET status = 'evaluated' WHERE id = ?", (sid,))
        return ProfileRow(cloud_id=0, tagline="t", body_md="## Body\n")

    monkeypatch.setattr(ap, "build_profile", build)
    assert ap.approve_one(db, sid, today=TODAY) == "failed"
    assert _watch_urls(db) == [URL]
    assert _count(db, "clouds") == 0


def test_failed_validation_leaves_the_watchlist_row_intact(db):
    _watch(db)
    sid = _row(db, score=1)
    assert ap.approve_one(db, sid, today=TODAY) == "failed"
    assert _watch_urls(db) == [URL]
