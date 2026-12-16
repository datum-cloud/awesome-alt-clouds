"""`import_to_turso.py --open-issues-only`: open `submission` issues -> submission batches.
GitHub is mocked everywhere; nothing here touches the network."""

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import import_to_turso as imp
from lib.clouds_repo import CloudRow, insert_cloud
from lib.db import apply_migrations, connect

MIGRATIONS = Path(__file__).resolve().parent.parent / "db" / "migrations"
ENV_VARS = ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN")


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ENV_VARS:
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


def _eval(name, url, score=2):
    return (
        "## Evaluation Results\n\n**Total Submitted:** 1\n\n---\n\n"
        f"### {name}\n\n**URL:** {url}\n**Score:** {score}/3\n\n"
        "| Criteria | Status | Evidence |\n|---|---|---|\n"
        "| Transparent Public Pricing | :white_check_mark: | x |\n"
        "| Usage-based Self-Service | :x: | x |\n"
        "| Production Indicators | :white_check_mark: | x |\n\n"
        "**AI-Generated Entry:**\n- **Category:** Workload Clouds\n\n---\n"
    )


def _issue(number, body="", labels=("submission",)):
    return {"number": number, "body": body, "labels": [{"name": n} for n in labels]}


def _comment(body, user_type="Bot", at="2026-02-01T10:00:00Z"):
    return {"body": body, "created_at": at, "user": {"type": user_type}}


class Resp:
    def __init__(self, data=None):
        self._data = data

    def raise_for_status(self):
        pass

    def json(self):
        return self._data


def _github(monkeypatch, issues, comments=None):
    calls = []

    def fake_get(url, headers=None, params=None, timeout=None):
        params = params or {}
        calls.append((url, dict(params)))
        if url.endswith("/issues"):
            data = issues
        else:
            data = (comments or {}).get(int(url.split("/")[-2]), [])
        size, page = params["per_page"], params["page"]
        return Resp(data[(page - 1) * size : page * size])

    def no_write(*a, **k):
        raise AssertionError("import must not write to GitHub")

    monkeypatch.setattr(imp.requests, "get", fake_get)
    monkeypatch.setattr(imp.requests, "post", no_write)
    monkeypatch.setattr(imp.requests, "patch", no_write)
    return calls


def _rows(db):
    return db.execute("SELECT * FROM submissions ORDER BY id")


def test_queued_without_evaluation(db, monkeypatch):
    calls = _github(monkeypatch, [_issue(7, "1. https://Alpha.example\n2. https://beta.example/x")])
    out = imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert out["batches"] == 1 and out["rows"] == 2
    rows = _rows(db)
    assert [r["url"] for r in rows] == ["https://alpha.example/", "https://beta.example/x"]
    assert {r["status"] for r in rows} == {"queued"}
    assert {r["issue_number"] for r in rows} == {7}
    (batch,) = db.execute("SELECT * FROM submission_batches")
    assert batch["source"] == "issue-import" and len(batch["token"]) >= 40
    assert {r["batch_id"] for r in rows} == {batch["id"]}
    assert out["issues"][0]["token"] == batch["token"]
    # only open `submission` issues are requested
    assert calls[0][1]["state"] == "open" and calls[0][1]["labels"] == "submission"


def test_evaluated_when_bot_comment_exists(db, monkeypatch):
    _github(
        monkeypatch,
        [_issue(3, "**URL:** https://gamma.example/")],
        {3: [_comment(_eval("Gamma", "https://gamma.example/"))]},
    )
    imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    (r,) = _rows(db)
    assert r["status"] == "evaluated" and r["name"] == "Gamma" and r["score"] == 2
    assert r["evaluated_at"] == "2026-02-01T10:00:00Z"
    assert '"self_service": false' in r["criteria"]
    assert r["category"] == "Workload Clouds" or r["category"] is None
    assert "Evaluation Results" in r["report_md"]


def test_human_comment_is_not_an_evaluation(db, monkeypatch):
    _github(
        monkeypatch,
        [_issue(3, "**URL:** https://gamma.example/")],
        {3: [_comment(_eval("Gamma", "https://gamma.example/"), user_type="User")]},
    )
    imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert _rows(db)[0]["status"] == "queued"


def test_unsafe_urls_and_names_are_skipped_with_reason(db, monkeypatch):
    logs = []
    _github(
        monkeypatch,
        [
            _issue(
                1,
                "1. http://127.0.0.1/admin\n2. https://localhost/\n3. https://user:pw@ok.example/\n"
                "4. https://good.example/",
            ),
            _issue(2, "**URL:** https://evil.example/"),
        ],
        {2: [_comment(_eval("Foo](https://phish.example) [Bar", "https://evil.example/"))]},
    )
    out = imp.import_open_issues(db, "o/r", "tok", log=logs.append)
    assert out["skipped"] == 3
    rows = {r["url"]: r for r in _rows(db)}
    assert set(rows) == {"https://good.example/", "https://evil.example/"}
    # unsafe name: the evaluation is ignored, the row is re-queued for a fresh evaluation
    assert rows["https://evil.example/"]["status"] == "queued"
    assert rows["https://evil.example/"]["name"] is None
    text = "\n".join(logs)
    assert "127.0.0.1" in text and "not public" in text and "credentials" in text
    assert "evaluation ignored" in text


def test_idempotent_rerun_creates_no_duplicates(db, monkeypatch):
    _github(monkeypatch, [_issue(7, "1. https://alpha.example/")])
    imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    again = imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert again["batches"] == 0 and again["rows"] == 0 and again["already"] == 1
    assert len(_rows(db)) == 1
    assert db.execute("SELECT count(*) AS n FROM submission_batches")[0]["n"] == 1
    # the issue still reports its (first-run) batch token, so --notify-issues can resume
    assert len(again["issues"]) == 1


def test_rerun_matches_equivalent_url_spelling(db, monkeypatch):
    _github(monkeypatch, [_issue(7, "1. https://Alpha.example")])
    imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    _github(monkeypatch, [_issue(7, "1. https://alpha.example/#top")])
    again = imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert again["rows"] == 0 and len(_rows(db)) == 1


def test_listed_cloud_is_skipped_and_prs_ignored(db, monkeypatch):
    insert_cloud(
        db,
        CloudRow(
            name="Listed",
            url="https://listed.example/",
            description="Runs things.",
            score=3,
            category="Workload Clouds",
        ),
    )
    pr = {**_issue(9, "1. https://pr.example/"), "pull_request": {}}
    _github(monkeypatch, [_issue(8, "1. https://listed.example"), pr])
    out = imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert out["skipped"] == 1 and out["batches"] == 0 and _rows(db) == []


def test_main_dry_run_uses_memory_db_and_never_notifies(monkeypatch, capsys):
    for var in ENV_VARS:
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("DATA_ENV", "production")  # must not matter for --dry-run
    _github(monkeypatch, [_issue(7, "1. https://alpha.example/")])
    called = []
    monkeypatch.setattr(imp, "notify_issues", lambda *a, **k: called.append(1))
    code = imp.main(["--open-issues-only", "--dry-run", "--notify-issues", "--token", "t"])
    out = capsys.readouterr().out
    assert code == 0 and not called
    assert "DRY RUN" in out and "alpha.example" in out and "batches=1 rows=1" in out


def test_main_requires_token_and_open_issues_for_notify(monkeypatch, capsys):
    for var in ("GH_TOKEN", "GITHUB_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    assert imp.main(["--open-issues-only", "--dry-run"]) == 2
    assert imp.main(["--notify-issues", "--dry-run", "--token", "t"]) == 2


class FakeHttp:
    def __init__(self):
        self.calls = []

    def _rec(self, method):
        def call(url, headers=None, json=None, timeout=None):
            self.calls.append((method, url, json))
            return Resp()

        return call

    @property
    def post(self):
        return self._rec("post")

    @property
    def patch(self):
        return self._rec("patch")


def test_notify_comments_labels_and_closes_once():
    http = FakeHttp()
    issues = [
        {"number": 7, "token": "TOK7", "labels": {"submission"}},
        {"number": 8, "token": "TOK8", "labels": {"submission", "migrated-to-db"}},
    ]
    done = imp.notify_issues("o/r", "ghtok", issues, http=http, log=lambda m: None)
    assert done == 1
    methods = [(m, u.rsplit("/issues", 1)[1]) for m, u, _ in http.calls]
    assert methods == [("post", "/7/comments"), ("post", "/7/labels"), ("patch", "/7")]
    assert "https://www.alt-cloud.org/awesome/submit/status/TOK7" in http.calls[0][2]["body"]
    assert http.calls[1][2] == {"labels": ["migrated-to-db"]}
    assert http.calls[2][2]["state"] == "closed"


def test_extract_issue_urls_formats():
    assert imp.extract_issue_urls("**URL:** https://a.example/.") == ["https://a.example/"]
    assert imp.extract_issue_urls("see https://github.com/x and https://b.example/ ok") == [
        "https://b.example/"
    ]
    body = "\n".join(f"{i}. https://s{i}.example/" for i in range(1, 9))
    assert len(imp.extract_issue_urls(body)) == 5


# --- adoption of rows a phase-1 import left without a batch -----------------


def _phase1_row(db, issue, url, name="Gamma"):
    from lib.submissions_repo import SubmissionRow, record_evaluation

    record_evaluation(
        db,
        SubmissionRow(
            issue_number=issue,
            url=url,
            evaluated_at="2026-02-01T10:00:00Z",
            name=name,
            score=2,
            criteria={"pricing": True},
            category="Workload Clouds",
        ),
    )


def test_phase1_rows_are_adopted_into_a_batch_and_keep_their_status(db, monkeypatch):
    _phase1_row(db, 5, "https://gamma.example/")
    (before,) = _rows(db)
    assert before["batch_id"] is None and before["status"] == "evaluated"
    _github(monkeypatch, [_issue(5, "**URL:** https://gamma.example/")])
    out = imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert out["batches"] == 1 and out["adopted"] == 1 and out["rows"] == 0
    (after,) = _rows(db)
    (batch,) = db.execute("SELECT * FROM submission_batches")
    assert after["batch_id"] == batch["id"] and batch["source"] == "issue-import"
    assert after["status"] == "evaluated" and after["name"] == "Gamma"  # not requeued
    assert out["issues"] == [{"number": 5, "token": batch["token"], "labels": set(["submission"])}]


def test_adoption_is_idempotent(db, monkeypatch):
    _phase1_row(db, 5, "https://gamma.example/")
    _github(monkeypatch, [_issue(5, "**URL:** https://gamma.example/")])
    imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    again = imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert again["batches"] == 0 and again["adopted"] == 0
    assert db.execute("SELECT count(*) AS n FROM submission_batches")[0]["n"] == 1
    assert len(again["issues"]) == 1  # still notifiable, once (notify skips labelled issues)


def test_issue_with_adopted_and_new_urls_gets_one_batch(db, monkeypatch):
    _phase1_row(db, 5, "https://gamma.example/")
    _github(monkeypatch, [_issue(5, "1. https://gamma.example/\n2. https://new.example/")])
    out = imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    assert out["batches"] == 1 and out["adopted"] == 1 and out["rows"] == 1
    rows = {r["url"]: r for r in _rows(db)}
    assert rows["https://new.example/"]["status"] == "queued"
    assert rows["https://gamma.example/"]["status"] == "evaluated"
    assert (
        len({r["batch_id"] for r in rows.values()}) == 1
        and rows["https://new.example/"]["batch_id"]
    )


def test_adoption_only_touches_the_same_issue(db, monkeypatch):
    _phase1_row(db, 5, "https://gamma.example/")
    _phase1_row(db, 6, "https://other.example/", "Other")  # closed issue: not listed
    _github(monkeypatch, [_issue(5, "**URL:** https://gamma.example/")])
    imp.import_open_issues(db, "o/r", "tok", log=lambda m: None)
    by_issue = {r["issue_number"]: r for r in _rows(db)}
    assert by_issue[5]["batch_id"] is not None and by_issue[6]["batch_id"] is None


def test_dry_run_summary_reports_adoption(monkeypatch, capsys, db):
    _phase1_row(db, 5, "https://gamma.example/")
    monkeypatch.setattr(imp, "_memory_db", lambda: db)
    monkeypatch.setattr(imp, "apply_migrations", lambda *a, **k: [])
    _github(monkeypatch, [_issue(5, "**URL:** https://gamma.example/")])
    assert imp.main(["--open-issues-only", "--dry-run", "--token", "t"]) == 0
    out = capsys.readouterr().out
    assert "adopted into a new batch" in out and "adopted=1" in out and "DRY RUN" in out
