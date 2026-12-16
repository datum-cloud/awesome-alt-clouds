import os
import sys

import pytest
import requests

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib import db as db_mod
from lib.db import DbError, HttpDb, apply_migrations, connect

MIGRATIONS = os.path.join(os.path.dirname(__file__), "..", "db", "migrations")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)


def test_connect_file_executes_and_returns_dicts(tmp_path):
    db = connect(f"file:{tmp_path}/t.db")
    assert db.execute("select 1 as x") == [{"x": 1}]


def test_execute_supports_params_and_named_params(tmp_path):
    db = connect(f"file:{tmp_path}/t.db")
    db.execute("create table t (a integer, b text)")
    db.execute("insert into t values (?, ?)", [1, "x"])
    db.execute("insert into t values (:a, :b)", {"a": 2, "b": "y"})
    assert db.execute("select a, b from t order by a") == [
        {"a": 1, "b": "x"},
        {"a": 2, "b": "y"},
    ]


def test_execute_error_raises_dberror(tmp_path):
    db = connect(f"file:{tmp_path}/t.db")
    with pytest.raises(DbError):
        db.execute("select * from missing_table")


def test_foreign_keys_enforced(tmp_path):
    db = connect(f"file:{tmp_path}/t.db")
    db.execute("create table p (id integer primary key)")
    db.execute("create table c (pid integer references p(id))")
    with pytest.raises(DbError):
        db.execute("insert into c values (99)")


def test_batch_is_atomic(tmp_path):
    db = connect(f"file:{tmp_path}/t.db")
    db.execute("create table t (a text unique)")
    with pytest.raises(DbError):
        db.batch([("insert into t values (?)", ["a"]), ("insert into t values (?)", ["a"])])
    assert db.execute("select count(*) as n from t") == [{"n": 0}]


def test_batch_commits_all(tmp_path):
    db = connect(f"file:{tmp_path}/t.db")
    db.execute("create table t (a text unique)")
    db.batch([("insert into t values (?)", ["a"]), ("insert into t values (?)", ["b"])])
    assert db.execute("select count(*) as n from t") == [{"n": 2}]


def test_apply_migrations_idempotent(tmp_path):
    db = connect(f"file:{tmp_path}/t.db")
    assert apply_migrations(db, MIGRATIONS) == [
        "0001_init",
        "0002_intake",
        "0003_graduation_eval",
        "0004_settings",
        "0005_cloud_hidden",
    ]
    assert apply_migrations(db, MIGRATIONS) == []
    tables = {r["name"] for r in db.execute("select name from sqlite_master where type = 'table'")}
    assert {
        "clouds",
        "cloud_tags",
        "profiles",
        "profile_updates",
        "watchlist",
        "submissions",
        "schema_migrations",
    } <= tables
    assert db.execute("select version from schema_migrations") == [
        {"version": "0001_init"},
        {"version": "0002_intake"},
        {"version": "0003_graduation_eval"},
        {"version": "0004_settings"},
        {"version": "0005_cloud_hidden"},
    ]


def test_apply_migrations_applies_new_files_in_order(tmp_path):
    mdir = tmp_path / "m"
    mdir.mkdir()
    (mdir / "0002_b.sql").write_text("create table b (x integer);\n")
    (mdir / "0001_a.sql").write_text(
        "create table schema_migrations (version text primary key, applied_at text not null);\n"
        "-- a comment; with a semicolon\ncreate table a (x integer);\n"
    )
    db = connect(f"file:{tmp_path}/t.db")
    assert apply_migrations(db, mdir) == ["0001_a", "0002_b"]
    (mdir / "0003_c.sql").write_text("create table c (x integer);\n")
    assert apply_migrations(db, mdir) == ["0003_c"]


def test_failed_migration_is_not_recorded(tmp_path):
    mdir = tmp_path / "m"
    mdir.mkdir()
    (mdir / "0001_a.sql").write_text(
        "create table schema_migrations (version text primary key, applied_at text not null);\n"
        "create table a (x integer);\n"
        "insert into nope values (1);\n"
    )
    db = connect(f"file:{tmp_path}/t.db")
    with pytest.raises(DbError):
        apply_migrations(db, mdir)
    tables = {r["name"] for r in db.execute("select name from sqlite_master where type = 'table'")}
    assert "a" not in tables


@pytest.mark.parametrize(
    "data_env,url,ok",
    [
        ("production", "libsql://alt-clouds-pv-x-datum.turso.io", False),
        ("preview", "libsql://alt-cloud-datum.turso.io", False),
        ("production", "file:x.db", False),
        ("preview", "libsql://alt-clouds-pv-x-datum.turso.io", True),
        ("production", "libsql://alt-cloud-datum.turso.io", True),
        ("production", "libsql://alt-cloud-other.turso.io", False),
        ("production", "libsql://alt-clouds-datum.turso.io", False),  # the old name
        ("production", "http://alt-cloud-datum.turso.io", False),
        ("production", "ws://alt-cloud-datum.turso.io", False),
        ("production", "https://alt-cloud-datum.turso.io", True),
        ("production", "LIBSQL://ALT-CLOUD-DATUM.TURSO.IO", True),
        ("production", "libsql://alt-cloud-datum.evil.example", False),
        ("preview", "libsql://alt-clouds-pv-x-datum.turso.io.evil.example", False),
        ("preview", "http://alt-clouds-pv-x-datum.turso.io", False),
        ("preview", "https://alt-clouds-pv-x-datum.turso.io", True),
        ("preview", "file:x.db", False),
        ("bogus", "file:x.db", False),
        ("local", "file:x.db", True),
        ("", "file:x.db", True),
        (None, "x.db", True),
    ],
)
def test_assert_db_matches_env(data_env, url, ok):
    if ok:
        db_mod.assert_db_matches_env(url, data_env, "datum")
    else:
        with pytest.raises(DbError):
            db_mod.assert_db_matches_env(url, data_env, "datum")


def test_org_is_case_insensitive():
    db_mod.assert_db_matches_env("libsql://alt-cloud-datum.turso.io", "production", "Datum")


def test_production_requires_org():
    with pytest.raises(DbError):
        db_mod.assert_db_matches_env("libsql://alt-cloud-datum.turso.io", "production", None)


@pytest.mark.parametrize(
    "data_env,url,ok",
    [
        ("production", "libsql://alt-clouds-pv-x-datum.turso.io", False),
        ("preview", "libsql://alt-cloud-datum.turso.io", False),
        ("production", "file:x.db", False),
        ("preview", "libsql://alt-clouds-pv-x-datum.turso.io", True),
        ("production", "libsql://alt-cloud-datum.turso.io", True),
    ],
)
def test_connect_refuses_env_db_mismatch(monkeypatch, data_env, url, ok):
    monkeypatch.setenv("DATA_ENV", data_env)
    monkeypatch.setenv("TURSO_ORG", "datum")
    if ok:
        assert isinstance(connect(url, "tok"), HttpDb)
    else:
        with pytest.raises(DbError):
            connect(url, "tok")


def test_connect_reads_env_defaults(monkeypatch, tmp_path):
    monkeypatch.setenv("TURSO_DATABASE_URL", f"file:{tmp_path}/e.db")
    assert connect().execute("select 2 as y") == [{"y": 2}]


def test_connect_without_url_raises():
    with pytest.raises(DbError):
        connect()


def test_libsql_scheme_rewritten_to_https():
    db = connect("libsql://alt-clouds-pv-x-datum.turso.io", "tok")
    assert db.base_url == "https://alt-clouds-pv-x-datum.turso.io"


class FakeResponse:
    def __init__(self, payload, status=200):
        self._payload = payload
        self.status_code = status
        self.text = str(payload)

    def json(self):
        return self._payload


def _ok_execute(rows, cols):
    return {
        "results": [
            {
                "type": "ok",
                "response": {
                    "type": "execute",
                    "result": {
                        "cols": [{"name": c} for c in cols],
                        "rows": rows,
                        "affected_row_count": 0,
                        "last_insert_rowid": None,
                    },
                },
            },
            {"type": "ok", "response": {"type": "close"}},
        ]
    }


def test_http_db_encodes_hrana_args(monkeypatch):
    calls = []

    def fake_post(url, json=None, headers=None, timeout=None):
        calls.append((url, json, headers))
        return FakeResponse(
            _ok_execute(
                [
                    [
                        {"type": "integer", "value": "5"},
                        {"type": "text", "value": "a"},
                        {"type": "null"},
                        {"type": "float", "value": 1.5},
                        {"type": "blob", "base64": "aGk="},
                    ]
                ],
                ["i", "t", "n", "f", "b"],
            )
        )

    monkeypatch.setattr(requests, "post", fake_post)
    db = HttpDb("https://h.turso.io", "tok")
    rows = db.execute("select ?", [5, "a", None])
    url, body, headers = calls[0]
    assert url == "https://h.turso.io/v2/pipeline"
    assert headers["Authorization"] == "Bearer tok"
    stmt = body["requests"][0]
    assert stmt["type"] == "execute"
    assert stmt["stmt"]["sql"] == "select ?"
    assert stmt["stmt"]["args"] == [
        {"type": "integer", "value": "5"},
        {"type": "text", "value": "a"},
        {"type": "null"},
    ]
    assert body["requests"][-1] == {"type": "close"}
    assert rows == [{"i": 5, "t": "a", "n": None, "f": 1.5, "b": b"hi"}]


def test_http_db_error_raises_dberror(monkeypatch):
    payload = {"results": [{"type": "error", "error": {"message": "no such table: x"}}]}
    monkeypatch.setattr(requests, "post", lambda *a, **k: FakeResponse(payload))
    with pytest.raises(DbError, match="no such table"):
        HttpDb("https://h.turso.io", "tok").execute("select * from x")


def test_http_db_http_error_raises_dberror(monkeypatch):
    monkeypatch.setattr(requests, "post", lambda *a, **k: FakeResponse({}, status=401))
    with pytest.raises(DbError):
        HttpDb("https://h.turso.io", "tok").execute("select 1")


def test_http_db_transport_error_raises_dberror(monkeypatch):
    def boom(*a, **k):
        raise requests.ConnectionError("down")

    monkeypatch.setattr(requests, "post", boom)
    with pytest.raises(DbError):
        HttpDb("https://h.turso.io", "tok").execute("select 1")


def test_http_db_batch_builds_transaction_and_checks_errors(monkeypatch):
    calls = []

    def fake_post(url, json=None, headers=None, timeout=None):
        calls.append(json)
        return FakeResponse(
            {
                "results": [
                    {
                        "type": "ok",
                        "response": {
                            "type": "batch",
                            "result": {
                                "step_results": [{}, {}, None, None, {}],
                                "step_errors": [
                                    None,
                                    None,
                                    {"message": "UNIQUE constraint failed"},
                                    None,
                                    None,
                                ],
                            },
                        },
                    },
                    {"type": "ok", "response": {"type": "close"}},
                ]
            }
        )

    monkeypatch.setattr(requests, "post", fake_post)
    db = HttpDb("https://h.turso.io", "tok")
    with pytest.raises(DbError, match="UNIQUE"):
        db.batch([("insert into t values (?)", ["a"]), ("insert into t values (?)", ["a"])])
    steps = calls[0]["requests"][0]["batch"]["steps"]
    assert [s["stmt"]["sql"] for s in steps] == [
        "BEGIN",
        "insert into t values (?)",
        "insert into t values (?)",
        "COMMIT",
        "ROLLBACK",
    ]
    assert steps[0].get("condition") is None
    assert steps[1]["condition"] == {"type": "ok", "step": 0}
    assert steps[2]["condition"] == {"type": "ok", "step": 1}
    assert steps[3]["condition"] == {"type": "ok", "step": 2}
    assert steps[4]["condition"] == {"type": "not", "cond": {"type": "ok", "step": 3}}


def test_http_db_batch_success(monkeypatch):
    payload = {
        "results": [
            {
                "type": "ok",
                "response": {
                    "type": "batch",
                    "result": {
                        "step_results": [{}, {}, {}, None],
                        "step_errors": [None, None, None, None],
                    },
                },
            }
        ]
    }
    monkeypatch.setattr(requests, "post", lambda *a, **k: FakeResponse(payload))
    HttpDb("https://h.turso.io", "tok").batch([("insert into t values (1)", [])])
