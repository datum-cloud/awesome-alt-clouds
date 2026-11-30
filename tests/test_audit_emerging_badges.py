# tests/test_audit_emerging_badges.py
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from unittest.mock import patch

import audit_emerging_badges as aeb
from lib.clouds_repo import CloudRow, get_cloud, insert_cloud
from lib.db import apply_migrations, connect
from lib.taxonomy import INFRASTRUCTURE, SERVICE, WORKLOAD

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
    rows = [
        CloudRow("Alpha DB", "https://alpha.example.com/", "A database.", 3, WORKLOAD),
        CloudRow(
            "Turbopuffer",
            "https://turbopuffer.com/",
            "Vector database.",
            3,
            WORKLOAD,
            unverified=True,
            tags=("vector",),
        ),
        CloudRow(
            "LaunchDarkly",
            "https://launchdarkly.com/",
            "Feature management.",
            3,
            SERVICE,
            unverified=True,
        ),
        CloudRow(
            "Oxide Computer",
            "https://oxide.computer/",
            "Rack-scale computer.",
            3,
            INFRASTRUCTURE,
            unverified=True,
        ),
    ]
    for row in rows:
        insert_cloud(conn, row)
    return conn


def _result(score):
    return {
        "url": "x",
        "company_name": "x",
        "score": score,
        "criteria": [],
        "fetch_failed": False,
        "fetch_method": "requests",
        "page_content": "",
    }


def _fake(url):
    if "turbopuffer" in url:
        return _result(3)
    if "launchdarkly" in url:
        return _result(2)
    return _result(1)


class TestAudit:
    def test_audit_updates_score_keeps_unverified(self, db):
        with patch.object(aeb, "evaluate_service", side_effect=_fake):
            changed, flagged, total = aeb.audit(db)

        assert total == 3
        assert {c["name"] for c in changed} == {"LaunchDarkly"}
        ld = get_cloud(db, name="LaunchDarkly")
        assert ld.score == 2
        assert ld.unverified is True  # the audit never graduates
        assert ld.category == SERVICE
        tp = get_cloud(db, name="Turbopuffer")
        assert (tp.score, tp.unverified, tp.tags) == (3, True, ("vector",))

    def test_below_two_is_flagged_not_written(self, db):
        with patch.object(aeb, "evaluate_service", return_value=_result(1)):
            changed, flagged, total = aeb.audit(db)

        assert changed == []
        assert {f["name"] for f in flagged} == {"Turbopuffer", "LaunchDarkly", "Oxide Computer"}
        assert all(f["score"] == 1 for f in flagged)
        assert get_cloud(db, name="Oxide Computer").score == 3  # DB only stores 2 or 3

    def test_verified_entries_are_not_evaluated(self, db):
        seen = []

        def spy(url):
            seen.append(url)
            return _result(2)

        with patch.object(aeb, "evaluate_service", side_effect=spy):
            aeb.audit(db)

        assert "https://alpha.example.com/" not in seen
        assert get_cloud(db, name="Alpha DB").score == 3

    def test_a_failed_write_does_not_stop_the_audit(self, db):
        real = aeb.update_cloud
        calls = []

        def flaky(db_, row):
            calls.append(row.name)
            if row.name == "LaunchDarkly":
                raise aeb.DbError("boom")
            real(db_, row)

        with patch.object(aeb, "evaluate_service", return_value=_result(2)):
            with patch.object(aeb, "update_cloud", side_effect=flaky):
                changed, _, total = aeb.audit(db)

        assert total == 3
        assert "Oxide Computer" in calls
        assert {c["name"] for c in changed} == {"Turbopuffer", "Oxide Computer"}


class TestMain:
    def test_writes_report_updates_db_and_sets_output(self, tmp_path, db, db_url, monkeypatch):
        monkeypatch.chdir(tmp_path)
        monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
        out = tmp_path / "gh_output"
        monkeypatch.setenv("GITHUB_OUTPUT", str(out))

        with patch.object(aeb, "evaluate_service", return_value=_result(2)):
            assert aeb.main() == 0

        report = (tmp_path / "audit_report.md").read_text()
        assert "Badges corrected" in report
        assert get_cloud(connect(db_url), name="Turbopuffer").score == 2
        assert "changed=true\n" in out.read_text()
        assert "changed_count=3\n" in out.read_text()

    def test_no_change_reports_false(self, tmp_path, db, db_url, monkeypatch):
        monkeypatch.chdir(tmp_path)
        monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
        out = tmp_path / "gh_output"
        monkeypatch.setenv("GITHUB_OUTPUT", str(out))

        with patch.object(aeb, "evaluate_service", return_value=_result(3)):
            aeb.main()

        assert "changed=false\n" in out.read_text()
        assert "No badge corrections needed" in (tmp_path / "audit_report.md").read_text()

    def test_no_op_when_no_entries_found(self, tmp_path, db_url, monkeypatch):
        monkeypatch.chdir(tmp_path)
        monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
        monkeypatch.delenv("GITHUB_OUTPUT", raising=False)
        insert_cloud(
            connect(db_url), CloudRow("Alpha DB", "https://alpha.example.com/", "x", 3, WORKLOAD)
        )

        assert aeb.main() == 0

        assert "nothing to audit" in (tmp_path / "audit_report.md").read_text()

    def test_unreachable_database_is_fail_open(self, tmp_path, monkeypatch):
        monkeypatch.chdir(tmp_path)
        for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
            monkeypatch.delenv(var, raising=False)
        out = tmp_path / "gh_output"
        monkeypatch.setenv("GITHUB_OUTPUT", str(out))

        assert aeb.main() == 0

        assert "database" in (tmp_path / "audit_report.md").read_text().lower()
        assert "changed=false\n" in out.read_text()
