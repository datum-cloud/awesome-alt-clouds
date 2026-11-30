import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import watchlist_add as wa
from lib.db import apply_migrations, connect
from lib.submissions_repo import SubmissionRow, list_submissions, record_evaluation
from lib.watchlist_repo import list_watchlist

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))
URL = "https://acme.example/"

COMMENT = {
    "body": (
        "## Evaluation Results\n\n### Acme Cloud\n\n"
        f"**URL:** {URL}\n**Score:** 1/3\n**Category:** Infrastructure Clouds\n\n"
        "| Criterion | Result |\n|---|---|\n"
        "| Transparent Public Pricing | :x: |\n"
        "| Usage-based Self-Service | :white_check_mark: |\n"
        "| Production Indicators | :x: |\n"
    )
}


@pytest.fixture
def db_url(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    url = f"file:{tmp_path}/t.db"
    db = connect(url)
    apply_migrations(db, MIGRATIONS)
    record_evaluation(
        db, SubmissionRow(issue_number=7, url=URL, evaluated_at="2026-11-24T00:00:00Z", score=1)
    )
    return url


@pytest.fixture
def env(tmp_path, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.setenv("GH_TOKEN", "t")
    monkeypatch.setenv("REPO", "o/r")
    monkeypatch.setenv("ISSUE_NUMBER", "7")
    out = tmp_path / "gh_output"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    return out


def test_parse_evaluation_extracts_failed_criteria():
    data = wa.parse_evaluation([COMMENT])
    assert data["url"] == URL
    assert data["score"] == "1"
    assert data["failed"] == ["Transparent Public Pricing", "Production Indicators"]


def test_watchlist_add_writes_db(env, db_url, monkeypatch):
    monkeypatch.setattr(wa, "get_comments", lambda *a: [COMMENT])

    assert wa.main() == 0

    db = connect(db_url)
    [row] = list_watchlist(db)
    assert (row.name, row.url, row.category) == ("Acme Cloud", URL, "Infrastructure Clouds")
    assert row.reason_not_qualifying == (
        "Score 1/3: transparent public pricing; production indicators"
    )
    assert row.criteria_need == "Transparent Public Pricing; Production Indicators"
    [sub] = list_submissions(db)
    assert sub.decision == "watchlisted"
    assert sub.decided_at == row.date_added
    text = env.read_text()
    assert "status=added\n" in text and "name=Acme Cloud\n" in text


def test_watchlist_add_twice_reports_existing(env, db_url, monkeypatch):
    monkeypatch.setattr(wa, "get_comments", lambda *a: [COMMENT])
    assert wa.main() == 0
    assert wa.main() == 0

    assert len(list_watchlist(connect(db_url))) == 1
    assert env.read_text().count("status=exists\n") == 1


def test_score_zero_is_not_added(env, db_url, monkeypatch):
    zero = {"body": COMMENT["body"].replace("1/3", "0/3")}
    monkeypatch.setattr(wa, "get_comments", lambda *a: [zero])

    assert wa.main() == 0

    assert list_watchlist(connect(db_url)) == []
    assert "status=score_zero\n" in env.read_text()


def test_missing_submission_row_still_watchlists(env, db_url, monkeypatch):
    other = {"body": COMMENT["body"].replace(URL, "https://other.example/")}
    monkeypatch.setattr(wa, "get_comments", lambda *a: [other])

    assert wa.main() == 0

    assert [r.url for r in list_watchlist(connect(db_url))] == ["https://other.example/"]
    assert "status=added\n" in env.read_text()


def test_no_evaluation_comment_fails(env, monkeypatch):
    monkeypatch.setattr(wa, "get_comments", lambda *a: [])
    assert wa.main() == 1


def test_database_failure_exits_non_zero(env, monkeypatch):
    monkeypatch.setattr(wa, "get_comments", lambda *a: [COMMENT])
    monkeypatch.delenv("TURSO_DATABASE_URL")
    assert wa.main() == 1
    assert "status=error\n" in env.read_text()
