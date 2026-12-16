import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import graduation_bridge as gb
from lib.clouds_repo import CloudRow, get_cloud, insert_cloud
from lib.db import apply_migrations, connect
from lib.taxonomy import WORKLOAD

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))

BODY = """## Graduation Request

**Service:** [Turbopuffer](https://turbopuffer.com/)

**Why they should graduate from Unverified (🔵) to a verified listing:**
Pricing is public now.

**Evidence of criteria now met:**
https://turbopuffer.com/pricing

---
*Reported via the Alt Cloud browser extension.*
"""


class FakeGH:
    def __init__(self, open_=True):
        self.comments = []
        self.closed = []
        self.open = open_

    def is_open(self, n):
        return self.open

    def comment(self, n, body):
        self.comments.append((n, body))

    def close(self, n):
        self.closed.append(n)
        self.open = False


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    for name, url, unverified in (
        ("Turbopuffer", "https://turbopuffer.com/", True),
        ("Alpha DB", "https://alpha.example.com/", False),
    ):
        insert_cloud(
            conn,
            CloudRow(
                name=name,
                url=url,
                description="A database.",
                score=2,
                category=WORKLOAD,
                unverified=unverified,
            ),
        )
    return conn


@pytest.fixture(autouse=True)
def dispatched(monkeypatch):
    calls = []
    monkeypatch.setattr(
        gb, "dispatch", lambda ev, payload, target: calls.append((ev, payload, target.env)) or True
    )
    return calls


def _rows(db):
    return db.execute("SELECT * FROM graduation_requests ORDER BY id")


def test_bridge_creates_row_and_closes_issue(db, dispatched):
    gh = FakeGH()

    assert gb.run(db, gh, 326, "[Graduation] Turbopuffer", BODY) == "created"

    [row] = _rows(db)
    assert (row["source"], row["status"], row["ip_hash"]) == ("issue-import", "queued", None)
    assert row["cloud_id"] == get_cloud(db, name="Turbopuffer").id
    assert row["reason"] == "Pricing is public now."
    assert row["evidence"] == "https://turbopuffer.com/pricing"
    assert len(row["token"]) >= 40
    assert gh.closed == [326]
    [(n, text)] = gh.comments
    assert n == 326
    assert f"https://www.alt-cloud.org/graduate/status/{row['token']}" in text
    assert dispatched == [("evaluate-graduation", {"id": row["id"]}, "production")]
    marker = db.execute("SELECT actor, action, target_id FROM audit_log")[0]
    assert (marker["actor"], marker["action"], marker["target_id"]) == (
        "bot:graduation-bridge",
        "graduation.import",
        row["id"],
    )


def test_title_fallback_when_body_has_no_service_field(db):
    gh = FakeGH()
    assert gb.run(db, gh, 1, "[Graduation Request] turbopuffer", "nothing useful") == "created"
    assert _rows(db)[0]["reason"] is None


@pytest.mark.parametrize(
    "title,body,expected",
    [
        ("[Graduation] Nonexistent Cloud", "x", "no-match"),
        ("[Graduation] Alpha DB", "**Service:** [Alpha DB](https://a.example/)", "not-unverified"),
        ("[Graduation] ", "", "no-name"),
        ("[Graduation] " + "A" * 5000, "x", "no-name"),
    ],
)
def test_unmatched_requests_are_explained_and_closed_without_a_row(
    db, dispatched, title, body, expected
):
    gh = FakeGH()
    assert gb.run(db, gh, 7, title, body) == expected
    assert _rows(db) == []
    assert dispatched == []
    assert gh.closed == [7] and len(gh.comments) == 1


def test_comments_never_echo_issue_content(db):
    gh = FakeGH()
    evil = "[Graduation] <img src=x onerror=alert(1)> @everyone [click](https://evil.example)"
    gb.run(db, gh, 8, evil, "**Service:** [<script>x</script> @admin](https://evil.example)")
    [(_, text)] = gh.comments
    for needle in ("<img", "<script", "@everyone", "@admin", "evil.example", "onerror"):
        assert needle not in text


def test_hostile_body_is_stored_inert_and_capped(db):
    gh = FakeGH()
    body = (
        "**Service:** [Turbopuffer](https://turbopuffer.com/)\n\n"
        "**Why they should graduate from X:**\n"
        + "<script>alert(1)</script> "
        + "r" * 5000
        + "\n\n"
        "**Evidence of criteria now met:**\njavascript:alert(1) and http://169.254.169.254/x\n"
        + "z"
        * 500_000
    )
    assert gb.run(db, gh, 9, "[Graduation] Turbopuffer", body) == "created"
    [row] = _rows(db)
    assert row["reason"] is None or len(row["reason"]) <= 1000
    assert row["evidence"] is None  # not a public http(s) URL (SSRF-unsafe or wrong scheme)


def test_control_characters_in_reason_are_dropped(db):
    gh = FakeGH()
    body = (
        "**Service:** [Turbopuffer](https://t.example/)\n\n"
        "**Why they should graduate:**\nbad\x00text\n"
    )
    assert gb.run(db, gh, 10, "[Graduation] Turbopuffer", body) == "created"
    assert _rows(db)[0]["reason"] is None


def test_redelivery_of_the_same_issue_creates_no_second_row(db, dispatched):
    gh = FakeGH()
    assert gb.run(db, gh, 326, "[Graduation] Turbopuffer", BODY) == "created"
    gh2 = FakeGH(open_=False)  # the first run closed it
    assert gb.run(db, gh2, 326, "[Graduation] Turbopuffer", BODY) == "duplicate"
    assert len(_rows(db)) == 1
    assert gh2.comments == [] and gh2.closed == []
    assert len(dispatched) == 1


def test_redelivery_after_a_crashed_run_finishes_the_comment(db):
    gh = FakeGH()

    class Boom(FakeGH):
        def comment(self, n, body):
            raise RuntimeError("github down")

    with pytest.raises(RuntimeError):
        gb.run(db, Boom(), 326, "[Graduation] Turbopuffer", BODY)
    assert len(_rows(db)) == 1
    assert gb.run(db, gh, 326, "[Graduation] Turbopuffer", BODY) == "duplicate"
    assert len(_rows(db)) == 1
    assert gh.closed == [326] and len(gh.comments) == 1  # issue still open: finish the job


def test_three_open_requests_cap_applies_to_the_bridge_too(db, dispatched):
    for i in range(3):
        assert gb.run(db, FakeGH(), 100 + i, "[Graduation] Turbopuffer", BODY) == "created"
    gh = FakeGH()
    assert gb.run(db, gh, 200, "[Graduation] Turbopuffer", BODY) == "limit"
    assert len(_rows(db)) == 3 and gh.closed == [200]


def test_parse_issue():
    p = gb.parse_issue("[Graduation] Title Name", BODY)
    assert (p.name, p.reason, p.evidence) == (
        "Turbopuffer",
        "Pricing is public now.",
        "https://turbopuffer.com/pricing",
    )
    assert gb.parse_issue("Some random issue", "no service field").name is None


def test_github_client_uses_the_issues_api(monkeypatch):
    calls = []

    class Resp:
        status_code = 200

        def __init__(self, data=None):
            self._data = data or {}

        def raise_for_status(self):
            pass

        def json(self):
            return self._data

    monkeypatch.setattr(
        gb.requests, "post", lambda url, **kw: calls.append(("POST", url, kw)) or Resp()
    )
    monkeypatch.setattr(
        gb.requests, "patch", lambda url, **kw: calls.append(("PATCH", url, kw)) or Resp()
    )
    monkeypatch.setattr(
        gb.requests,
        "get",
        lambda url, **kw: calls.append(("GET", url, kw)) or Resp({"state": "open"}),
    )
    client = gb.GitHub("datum-cloud/awesome-alt-clouds", "tok")
    client.comment(5, "hello")
    client.close(5)
    assert client.is_open(5) is True
    base = "https://api.github.com/repos/datum-cloud/awesome-alt-clouds/issues/5"
    assert [(m, u) for m, u, _ in calls] == [
        ("POST", base + "/comments"),
        ("PATCH", base),
        ("GET", base),
    ]
    assert calls[0][2]["json"] == {"body": "hello"}
    assert calls[1][2]["json"] == {"state": "closed", "state_reason": "completed"}
    assert all(kw["headers"]["Authorization"] == "Bearer tok" for _, _, kw in calls)
    assert all(kw["timeout"] for _, _, kw in calls)


def test_main_reads_everything_from_the_environment(db, tmp_path, monkeypatch):
    monkeypatch.setenv("TURSO_DATABASE_URL", f"file:{tmp_path}/t.db")
    monkeypatch.setenv("ISSUE_TITLE", "[Graduation] Turbopuffer")
    monkeypatch.setenv("ISSUE_BODY", BODY)
    monkeypatch.setenv("ISSUE_NUMBER", "326")
    monkeypatch.setenv("GITHUB_REPOSITORY", "datum-cloud/awesome-alt-clouds")
    monkeypatch.setenv("GITHUB_TOKEN", "tok")
    gh = FakeGH()
    monkeypatch.setattr(gb, "GitHub", lambda repo, token: gh)
    assert gb.main() == 0
    assert len(_rows(db)) == 1 and gh.closed == [326]


def test_main_rejects_a_bad_issue_number(monkeypatch):
    monkeypatch.setenv("ISSUE_NUMBER", "3; rm -rf /")
    assert gb.main() == 1
