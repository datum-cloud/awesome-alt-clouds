import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib.clouds_repo import CloudRow, insert_cloud
from lib.db import apply_migrations, connect
from lib.submissions_repo import (
    SubmissionRow,
    count_submissions_for_url,
    list_submissions,
    record_evaluation,
    set_decision,
)
from lib.taxonomy import INFRASTRUCTURE

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


def _sub(issue_number=7, url="https://acme.example/", **kw):
    defaults = dict(evaluated_at="2026-01-02T00:00:00Z")
    defaults.update(kw)
    return SubmissionRow(issue_number=issue_number, url=url, **defaults)


def test_record_evaluation_roundtrip(db):
    row = _sub(
        name="Acme",
        score=2,
        criteria={"pricing": True, "self_service": True, "sla": False},
        category=INFRASTRUCTURE,
        tags=["gpu", "open-source"],
        report_md="## Report",
    )
    sub_id = record_evaluation(db, row)

    [got] = list_submissions(db)
    assert got == SubmissionRow(**{**row.__dict__, "id": sub_id})
    assert got.decision == "pending"


def test_record_evaluation_reeval_keeps_decision(db):
    first_id = record_evaluation(db, _sub(name="Acme", score=2, report_md="old"))
    set_decision(db, 7, "https://acme.example/", "rejected", decided_at="2026-01-03T00:00:00Z")

    second_id = record_evaluation(
        db,
        _sub(
            name="Acme v2",
            score=3,
            criteria={"pricing": True, "self_service": True, "sla": True},
            tags=["gpu"],
            report_md="new",
            evaluated_at="2026-02-01T00:00:00Z",
        ),
    )

    assert second_id == first_id
    [got] = list_submissions(db)
    assert got.name == "Acme v2"
    assert got.score == 3
    assert got.criteria == {"pricing": True, "self_service": True, "sla": True}
    assert got.tags == ["gpu"]
    assert got.report_md == "new"
    assert got.evaluated_at == "2026-02-01T00:00:00Z"
    # The maintainer's decision survives the re-evaluation.
    assert got.decision == "rejected"
    assert got.decided_at == "2026-01-03T00:00:00Z"


def test_record_evaluation_reeval_takes_new_decision_when_pending(db):
    record_evaluation(db, _sub())
    record_evaluation(db, _sub(decision="watchlisted", decided_at="2026-02-01T00:00:00Z"))

    [got] = list_submissions(db)
    assert got.decision == "watchlisted"
    assert got.decided_at == "2026-02-01T00:00:00Z"


def test_record_evaluation_rejects_unknown_decision(db):
    with pytest.raises(ValueError, match="decision"):
        record_evaluation(db, _sub(decision="maybe"))


def test_record_evaluation_allows_null_issue_number(db):
    # NULLs are distinct in a UNIQUE constraint, so form submissions (no issue)
    # always insert a new row.
    a = record_evaluation(db, _sub(issue_number=None))
    b = record_evaluation(db, _sub(issue_number=None))
    assert a != b
    assert len(list_submissions(db)) == 2


def test_set_decision_links_cloud(db):
    cloud_id = insert_cloud(
        db,
        CloudRow(
            name="Acme",
            url="https://acme.example/",
            description="Hosts.",
            score=3,
            category=INFRASTRUCTURE,
        ),
    )
    record_evaluation(db, _sub())

    set_decision(
        db,
        7,
        "https://acme.example/",
        "approved",
        cloud_id=cloud_id,
        decided_at="2026-01-05T00:00:00Z",
    )

    [got] = list_submissions(db)
    assert got.decision == "approved"
    assert got.cloud_id == cloud_id
    assert got.decided_at == "2026-01-05T00:00:00Z"


def test_set_decision_validates_and_requires_existing_row(db):
    record_evaluation(db, _sub())
    with pytest.raises(ValueError, match="decision"):
        set_decision(db, 7, "https://acme.example/", "bogus", decided_at="2026-01-05T00:00:00Z")
    with pytest.raises(ValueError, match="no submission"):
        set_decision(db, 99, "https://acme.example/", "approved", decided_at="2026-01-05T00:00:00Z")


def test_list_submissions_filters_by_url(db):
    record_evaluation(db, _sub(issue_number=1, url="https://a.example/"))
    record_evaluation(db, _sub(issue_number=2, url="https://b.example/"))

    assert [s.issue_number for s in list_submissions(db)] == [1, 2]
    assert [s.issue_number for s in list_submissions(db, url="https://b.example/")] == [2]


def test_count_submissions_for_url_normalizes_www_and_scheme(db):
    record_evaluation(db, _sub(issue_number=1, url="https://www.acme.example/pricing"))
    record_evaluation(db, _sub(issue_number=2, url="http://acme.example/"))
    record_evaluation(db, _sub(issue_number=3, url="https://other.example/"))

    assert count_submissions_for_url(db, "acme.example") == 2
    assert count_submissions_for_url(db, "other.example") == 1
    assert count_submissions_for_url(db, "missing.example") == 0
