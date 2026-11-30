import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import approve_submission as ap
from lib.clouds_repo import CloudRow, get_cloud, insert_cloud, list_clouds
from lib.db import DbError, apply_migrations, connect
from lib.profiles_repo import ProfileRow, get_profile
from lib.submissions_repo import SubmissionRow, list_submissions, record_evaluation
from lib.taxonomy import INFRASTRUCTURE, WORKLOAD

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))
TODAY = "2026-11-25"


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
        calls.append(service["name"])
        return ProfileRow(cloud_id=0, tagline=f"{service['name']} tagline", body_md="## Body\n")

    monkeypatch.setattr(ap, "build_profile", build)
    return calls


def _service(name="Acme Cloud", url="https://acme.example/", **kw):
    service = {
        "name": name,
        "url": url,
        "description": "Hosts things.",
        "category": INFRASTRUCTURE,
        "tags": ["gpu"],
        "score": 3,
        "needs_manual_review": False,
        "admin_approved": False,
    }
    service.update(kw)
    return service


def _data(*services, issue_number="12"):
    return {"services": list(services), "issue_number": issue_number}


def _cloud_count(db):
    return db.execute("SELECT count(*) AS n FROM clouds")[0]["n"]


def test_approve_inserts_cloud_and_draft_profile(db, fake_profile):
    [cloud] = ap.approve(db, _data(_service()), issue_number=12, today=TODAY)

    got = get_cloud(db, url="https://acme.example/")
    assert cloud == got
    assert got.slug == "acme-cloud"
    assert got.date_added == TODAY
    assert got.tags == ("gpu",)
    assert got.category == INFRASTRUCTURE

    profile = get_profile(db, got.id)
    assert profile.status == "draft"
    assert profile.tagline == "Acme Cloud tagline"

    [sub] = list_submissions(db)
    assert (sub.issue_number, sub.url, sub.decision) == (12, "https://acme.example/", "approved")
    assert sub.cloud_id == got.id
    assert sub.decided_at == TODAY
    assert fake_profile == ["Acme Cloud"]


def test_approve_keeps_existing_evaluation_row(db):
    record_evaluation(
        db,
        SubmissionRow(
            issue_number=12,
            url="https://acme.example/",
            evaluated_at="2026-11-24T00:00:00Z",
            name="Acme Cloud",
            score=3,
            criteria={"pricing": True, "self_service": True, "sla": True},
            report_md="## Report",
        ),
    )
    ap.approve(db, _data(_service()), issue_number=12, today=TODAY)

    [sub] = list_submissions(db)
    assert sub.decision == "approved"
    assert sub.report_md == "## Report"
    assert sub.criteria == {"pricing": True, "self_service": True, "sla": True}
    assert sub.evaluated_at == "2026-11-24T00:00:00Z"
    assert sub.cloud_id == get_cloud(db, url="https://acme.example/").id


def test_approve_without_profile_still_inserts(db, monkeypatch):
    monkeypatch.setattr(ap, "build_profile", lambda service: None)
    [cloud] = ap.approve(db, _data(_service()), issue_number=12, today=TODAY)
    assert get_profile(db, cloud.id) is None
    assert list_submissions(db)[0].decision == "approved"


def test_approve_survives_unwritable_profile(db, monkeypatch):
    bad = ProfileRow(cloud_id=0, pricing_model="barter")  # fails profile validation
    monkeypatch.setattr(ap, "build_profile", lambda service: bad)
    [cloud] = ap.approve(db, _data(_service()), issue_number=12, today=TODAY)
    assert get_profile(db, cloud.id) is None


def test_approve_rejects_duplicate_url(db):
    insert_cloud(
        db,
        CloudRow(
            name="Existing",
            url="https://acme.example/",
            description="x",
            score=3,
            category=INFRASTRUCTURE,
        ),
    )
    with pytest.raises(ap.ApprovalError) as exc:
        ap.approve(db, _data(_service()), issue_number=12, today=TODAY)
    assert exc.value.service_name == "Acme Cloud"
    assert "duplicate" in exc.value.reason
    assert _cloud_count(db) == 1
    assert list_submissions(db) == []


def test_approve_is_atomic(db, fake_profile):
    good = _service("Good Cloud", "https://good.example/")
    bad = _service("Bad Cloud", "https://bad.example/", category="Not A Category")
    with pytest.raises(ap.ApprovalError) as exc:
        ap.approve(db, _data(good, bad), issue_number=12, today=TODAY)
    assert exc.value.service_name == "Bad Cloud"
    assert _cloud_count(db) == 0
    assert list_submissions(db) == []
    assert fake_profile == []  # no LLM spend when validation fails


def test_approve_rejects_duplicates_within_the_submission(db):
    a = _service("Acme Cloud", "https://acme.example/")
    b = _service("Acme Two", "https://acme.example/")
    with pytest.raises(ap.ApprovalError) as exc:
        ap.approve(db, _data(a, b), issue_number=12, today=TODAY)
    assert exc.value.service_name == "Acme Two"
    assert _cloud_count(db) == 0

    c = _service("Acme Cloud", "https://other.example/")
    with pytest.raises(ap.ApprovalError):
        ap.approve(db, _data(a, c), issue_number=12, today=TODAY)
    assert _cloud_count(db) == 0


def test_approve_multiple_services_in_one_batch(db):
    a = _service("Alpha", "https://alpha.example/")
    b = _service("Beta", "https://beta.example/", category=WORKLOAD, tags=["llm-inference"])
    clouds = ap.approve(db, _data(a, b), issue_number=12, today=TODAY)
    assert [c.name for c in clouds] == ["Alpha", "Beta"]
    assert {c.name for c in list_clouds(db)} == {"Alpha", "Beta"}
    assert {s.decision for s in list_submissions(db)} == {"approved"}


def test_approve_accepts_single_service_format(db):
    [cloud] = ap.approve(db, _service(), issue_number=12, today=TODAY)
    assert cloud.name == "Acme Cloud"


def test_approve_wraps_db_errors(db):
    class Failing:
        def execute(self, sql, params=()):
            return db.execute(sql, params)

        def batch(self, stmts):
            raise DbError("boom")

    with pytest.raises(ap.ApprovalError) as exc:
        ap.approve(Failing(), _data(_service()), issue_number=12, today=TODAY)
    assert "boom" in exc.value.reason


def test_approve_twice_is_noop(db, fake_profile):
    first = ap.approve(db, _data(_service()), issue_number=12, today=TODAY)
    assert fake_profile == ["Acme Cloud"]

    again = ap.approve(db, _data(_service()), issue_number=12, today="2026-12-01")

    assert [c.name for c in again] == ["Acme Cloud"]
    assert again[0].id == first[0].id
    assert _cloud_count(db) == 1
    [sub] = list_submissions(db)
    assert sub.decided_at == TODAY  # untouched by the re-run
    assert fake_profile == ["Acme Cloud"]  # no second LLM call


def test_approve_rerun_only_writes_the_missing_services(db):
    a = _service("Alpha", "https://alpha.example/")
    ap.approve(db, _data(a), issue_number=12, today=TODAY)

    b = _service("Beta", "https://beta.example/")
    clouds = ap.approve(db, _data(a, b), issue_number=12, today=TODAY)

    assert [c.name for c in clouds] == ["Alpha", "Beta"]
    assert _cloud_count(db) == 2


def test_approve_same_url_other_issue_is_still_a_duplicate(db):
    ap.approve(db, _data(_service()), issue_number=12, today=TODAY)
    with pytest.raises(ap.ApprovalError) as exc:
        ap.approve(db, _data(_service()), issue_number=13, today=TODAY)
    assert "duplicate" in exc.value.reason


def test_approve_post_commit_read_failure_does_not_claim_nothing_was_written(db, monkeypatch):
    def broken_get_cloud(db, **kw):
        raise DbError("read timed out")

    monkeypatch.setattr(ap, "get_cloud", broken_get_cloud)

    clouds = ap.approve(db, _data(_service()), issue_number=12, today=TODAY)

    assert [c.name for c in clouds] == ["Acme Cloud"]
    assert clouds[0].slug == "acme-cloud"
    assert _cloud_count(db) == 1  # the batch committed


def test_main_rerun_succeeds(tmp_path, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.setenv("ISSUE_NUMBER", "12")
    out = tmp_path / "gh_output"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    _write_data(tmp_path, _data(_service("Alpha", "https://alpha.example/")))

    assert ap.main() == 0
    assert ap.main() == 0
    assert out.read_text().count("approved_names=Alpha\n") == 2
    assert _cloud_count(connect(db_url)) == 1


def test_approve_unverified_flag(db):
    [cloud] = ap.approve(db, _data(_service(unverified=True)), issue_number=12, today=TODAY)
    assert cloud.unverified is True


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _write_data(tmp_path, data):
    (tmp_path / "submission_data.json").write_text(json.dumps(data))


def test_main_writes_output_and_returns_zero(tmp_path, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.setenv("ISSUE_NUMBER", "12")
    out = tmp_path / "gh_output"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    _write_data(
        tmp_path,
        _data(
            _service("Alpha", "https://alpha.example/"), _service("Beta", "https://beta.example/")
        ),
    )

    assert ap.main() == 0
    assert "approved_names=Alpha, Beta\n" in out.read_text()
    assert not (tmp_path / "approval_error.md").exists()
    assert _cloud_count(connect(db_url)) == 2


def test_main_failure_writes_error_file_and_returns_one(tmp_path, db_url, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TURSO_DATABASE_URL", db_url)
    monkeypatch.setenv("ISSUE_NUMBER", "12")
    monkeypatch.delenv("GITHUB_OUTPUT", raising=False)
    _write_data(tmp_path, _data(_service(category="Nope")))

    assert ap.main() == 1
    text = (tmp_path / "approval_error.md").read_text()
    assert "Acme Cloud" in text and "unknown category" in text
    assert _cloud_count(connect(db_url)) == 0


def test_main_unreachable_db_fails_loudly(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.setenv("ISSUE_NUMBER", "12")
    _write_data(tmp_path, _data(_service()))

    assert ap.main() == 1
    assert "TURSO_DATABASE_URL" in (tmp_path / "approval_error.md").read_text()


def test_main_without_submission_data_is_a_noop(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert ap.main() == 0
