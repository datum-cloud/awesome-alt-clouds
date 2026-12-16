import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import evaluate_graduation as eg
from lib.clouds_repo import CloudRow, get_cloud, insert_cloud
from lib.db import apply_migrations, connect
from lib.intake_repo import get_graduation
from lib.taxonomy import SERVICE, WORKLOAD

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


@pytest.fixture
def db_url(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    url = f"file:{tmp_path}/t.db"
    apply_migrations(connect(url), MIGRATIONS)
    monkeypatch.setenv("TURSO_DATABASE_URL", url)
    return url


@pytest.fixture
def db(db_url):
    conn = connect(db_url)
    insert_cloud(
        conn,
        CloudRow(
            name="Alpha DB",
            url="https://alpha.example.com/",
            description="A database.",
            score=3,
            category=WORKLOAD,
        ),
    )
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
        ),
    )
    return conn


_n = [0]


def _request(db, name="Turbopuffer", status="queued"):
    _n[0] += 1
    cloud = get_cloud(db, name=name)
    return db.execute(
        "INSERT INTO graduation_requests (cloud_id, token, source, status, created_at,"
        " status_changed_at) VALUES (?, ?, 'form', ?, '2026-11-25T00:00:00Z',"
        " '2026-11-25T00:00:00Z') RETURNING id",
        (cloud.id, f"tok-{_n[0]}", status),
    )[0]["id"]


def _result(score):
    return {
        "url": "https://turbopuffer.com/",
        "company_name": "Turbopuffer",
        "score": score,
        "criteria": [
            {"name": "Transparent Public Pricing", "passed": True, "evidence": "https://x/p"},
            {"name": "Usage-based Self-Service", "passed": score >= 2, "evidence": "Sign up"},
            {"name": "Production Indicators", "passed": score == 3, "evidence": "status"},
        ],
        "fetch_failed": False,
        "fetch_method": "requests",
        "page_content": "content",
    }


def _audit(db, gid):
    return db.execute(
        "SELECT actor, action, payload FROM audit_log WHERE target_type = 'graduation'"
        " AND target_id = ? ORDER BY id",
        (gid,),
    )


def _patch(monkeypatch, result, metadata=None):
    monkeypatch.setattr(eg, "evaluate_service", lambda url: dict(result))
    monkeypatch.setattr(eg, "generate_metadata", lambda url, content="": metadata)


def test_evaluate_graduation_by_id(db, monkeypatch):
    gid = _request(db)
    seen = []
    monkeypatch.setattr(eg, "evaluate_service", lambda url: seen.append(url) or _result(3))
    monkeypatch.setattr(
        eg,
        "generate_metadata",
        lambda url, content="": {
            "name": "Turbopuffer",
            "description": "Fast serverless vector database.",
            "category": WORKLOAD,
            "tags": ["vector", "open-source"],
        },
    )

    assert eg.evaluate_row(db, gid) == "evaluated"

    assert seen == ["https://turbopuffer.com/"]  # the URL comes from the cloud row
    row = get_graduation(db, gid)
    assert row.status == "evaluated"
    assert row.score == 3
    assert row.criteria == {"pricing": True, "self_service": True, "sla": True}
    assert row.report_md and "Turbopuffer" in row.report_md
    assert row.target_category == WORKLOAD
    assert row.suggested["tags"] == ["vector", "open-source"]
    assert row.evaluated_at and row.last_error is None
    actions = [a["action"] for a in _audit(db, gid)]
    assert actions == ["graduation.evaluate_start", "graduation.evaluate_finish"]
    assert all(a["actor"] == "bot:evaluate-graduation" for a in _audit(db, gid))
    # evaluation never touches the cloud
    assert get_cloud(db, name="Turbopuffer").unverified is True


def test_low_score_is_still_evaluated_for_the_admin(db, monkeypatch):
    gid = _request(db)
    _patch(monkeypatch, _result(1))
    assert eg.evaluate_row(db, gid) == "evaluated"
    row = get_graduation(db, gid)
    assert row.score == 1 and row.target_category == WORKLOAD


def test_category_suggestion_is_validated_and_tags_follow_it(db, monkeypatch):
    gid = _request(db)
    _patch(
        monkeypatch,
        _result(3),
        {"name": "Turbopuffer", "description": "d", "category": SERVICE, "tags": ["vector", "gpu"]},
    )
    eg.evaluate_row(db, gid)
    row = get_graduation(db, gid)
    assert row.target_category == SERVICE
    assert row.suggested["tags"] == ["gpu"]  # workload tag dropped outside Workload

    gid2 = _request(db, status="queued")
    _patch(
        monkeypatch,
        _result(3),
        {"name": "Turbopuffer", "description": "d", "category": "Nope Clouds", "tags": []},
    )
    eg.evaluate_row(db, gid2)
    assert get_graduation(db, gid2).target_category == WORKLOAD  # falls back to current


def test_invalid_llm_tags_keep_the_clouds_existing_tags(db, monkeypatch):
    gid = _request(db)
    _patch(
        monkeypatch,
        _result(3),
        {"name": "Turbopuffer", "description": "d", "category": WORKLOAD, "tags": ["not-a-tag"]},
    )
    eg.evaluate_row(db, gid)
    assert get_graduation(db, gid).suggested["tags"] == ["vector"]  # not wiped


def test_any_exception_marks_failed_with_error(db, monkeypatch):
    gid = _request(db)

    def boom(url):
        raise RuntimeError("fetch exploded")

    monkeypatch.setattr(eg, "evaluate_service", boom)
    assert eg.evaluate_row(db, gid) == "failed"
    row = get_graduation(db, gid)
    assert row.status == "failed" and "fetch exploded" in row.last_error


def test_row_not_queued_is_skipped(db, monkeypatch):
    gid = _request(db, status="evaluated")
    monkeypatch.setattr(eg, "evaluate_service", lambda url: pytest.fail("must not fetch"))
    assert eg.evaluate_row(db, gid) == "skipped"
    assert get_graduation(db, gid).status == "evaluated"
    assert _audit(db, gid) == []


def test_already_verified_cloud_ends_duplicate(db, monkeypatch):
    gid = _request(db, name="Alpha DB")
    monkeypatch.setattr(eg, "evaluate_service", lambda url: pytest.fail("must not fetch"))
    assert eg.evaluate_row(db, gid) == "duplicate"
    assert "Already verified" in get_graduation(db, gid).report_md


def test_main_is_fail_open(db_url, db, monkeypatch):
    gid = _request(db)
    _patch(monkeypatch, _result(2))
    assert eg.main(["--id", str(gid)]) == 0
    assert get_graduation(db, gid).status == "evaluated"
    assert eg.main(["--id", "9999"]) == 0  # unknown id: warning, exit 0
    monkeypatch.delenv("TURSO_DATABASE_URL")
    assert eg.main(["--id", str(gid)]) == 0  # unreachable database: exit 0


def test_concurrent_second_run_does_not_evaluate_twice(db, monkeypatch):
    gid = _request(db)
    calls = []
    monkeypatch.setattr(eg, "evaluate_service", lambda url: calls.append(1) or _result(3))
    monkeypatch.setattr(eg, "generate_metadata", lambda url, content="": None)
    assert eg.evaluate_row(db, gid) == "evaluated"
    assert eg.evaluate_row(db, gid) == "skipped"
    assert calls == [1]
    assert json.loads(db.execute("SELECT criteria FROM graduation_requests")[0]["criteria"])
