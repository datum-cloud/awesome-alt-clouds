import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import approve_graduation as ag
from lib.clouds_repo import CloudRow, get_cloud, insert_cloud
from lib.db import apply_migrations, connect
from lib.taxonomy import SERVICE, WORKLOAD

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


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
    return conn


def test_approve_graduation_clears_badge_and_moves_category(db):
    before = get_cloud(db, name="Turbopuffer")

    row = ag.approve_graduation(
        db, name="Turbopuffer", score=3, tags=["open-source", "region:eu"], category=SERVICE
    )

    got = get_cloud(db, name="Turbopuffer")
    assert row == got
    assert got.unverified is False
    assert got.category == SERVICE
    assert got.score == 3
    assert got.tags == ("open-source", "region:eu")
    assert got.slug == before.slug
    assert got.date_added == "2026-01-01"
    assert got.description == "Vector database."


def test_approve_graduation_none_category_keeps_current(db):
    row = ag.approve_graduation(db, name="turbopuffer", score=2, tags=["vector"], category=None)
    assert row.category == WORKLOAD
    assert row.unverified is False


def test_approve_graduation_missing_entry_raises(db):
    with pytest.raises(ValueError, match="Nonexistent"):
        ag.approve_graduation(db, name="Nonexistent", score=3, tags=[], category=None)


def test_approve_graduation_not_unverified_raises(db):
    with pytest.raises(ValueError, match="not flagged"):
        ag.approve_graduation(db, name="Alpha DB", score=3, tags=[], category=None)
    assert get_cloud(db, name="Alpha DB").score == 3


def test_approve_graduation_invalid_category_raises_and_changes_nothing(db):
    with pytest.raises(ValueError, match="category"):
        ag.approve_graduation(db, name="Turbopuffer", score=3, tags=[], category="Nope")
    assert get_cloud(db, name="Turbopuffer").unverified is True


def test_approve_graduation_rejects_low_score(db):
    with pytest.raises(ValueError, match="score"):
        ag.approve_graduation(db, name="Turbopuffer", score=1, tags=[], category=None)
    assert get_cloud(db, name="Turbopuffer").unverified is True


# --- CLI -------------------------------------------------------------------

DATA = {
    "issue_number": "326",
    "name": "Turbopuffer",
    "url": "https://turbopuffer.com/",
    "old_category": WORKLOAD,
    "new_category": WORKLOAD,
    "tags": ["vector", "open-source"],
    "score": 3,
    "description": "Fast serverless vector database.",
}


def test_main_graduates_and_writes_output(tmp_path, db, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    out = tmp_path / "gh_output"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    (tmp_path / "graduation_data.json").write_text(json.dumps(DATA))

    assert ag.main() == 0

    assert get_cloud(connect(db_url), name="Turbopuffer").unverified is False
    assert "graduated_name=Turbopuffer\n" in out.read_text()
    assert not (tmp_path / "approval_error.md").exists()


def test_main_rerun_after_graduation_is_a_noop_success(tmp_path, db, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.delenv("GITHUB_OUTPUT", raising=False)
    (tmp_path / "graduation_data.json").write_text(json.dumps(DATA))

    assert ag.main() == 0
    assert ag.main() == 0
    assert not (tmp_path / "approval_error.md").exists()


def test_main_failure_writes_error_file_and_returns_one(tmp_path, db, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    (tmp_path / "graduation_data.json").write_text(json.dumps({**DATA, "name": "Nonexistent"}))

    assert ag.main() == 1
    assert "Nonexistent" in (tmp_path / "approval_error.md").read_text()


def test_main_unreachable_db_fails_loudly(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    (tmp_path / "graduation_data.json").write_text(json.dumps(DATA))

    assert ag.main() == 1
    assert (tmp_path / "approval_error.md").exists()


def test_main_without_data_file_is_a_noop(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert ag.main() == 0


def test_main_missing_name_writes_error_file(tmp_path, db, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    data = {k: v for k, v in DATA.items() if k != "name"}
    (tmp_path / "graduation_data.json").write_text(json.dumps(data))

    assert ag.main() == 1
    assert "name" in (tmp_path / "approval_error.md").read_text()
    assert get_cloud(db, name="Turbopuffer").unverified is True


def test_main_invalid_json_writes_error_file(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "graduation_data.json").write_text("{not json")

    assert ag.main() == 1
    assert "graduation_data.json" in (tmp_path / "approval_error.md").read_text()


def test_main_read_back_failure_after_commit_says_it_was_written(tmp_path, db, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    (tmp_path / "graduation_data.json").write_text(json.dumps(DATA))
    real_get = ag.get_cloud
    calls = {"n": 0}

    def flaky_get(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] >= 3:  # main's check, approve's lookup, then the read-back
            raise ag.DbError("connection reset")
        return real_get(*args, **kwargs)

    monkeypatch.setattr(ag, "get_cloud", flaky_get)

    assert ag.main() == 1
    text = (tmp_path / "approval_error.md").read_text()
    assert "Nothing was written" not in text
    assert "was written" in text
    assert "connection reset" in text
    assert get_cloud(connect(db_url), name="Turbopuffer").unverified is False
