"""libSQL / SQLite client shared by the pipeline scripts.

`connect()` returns a `Db` backed by either stdlib `sqlite3` (a `file:` URL or
bare path, for dev and tests) or Turso's Hrana HTTP API (`libsql://` or
`https://`, via `requests`, so there is no native dependency).

Both backends expose the same two calls:

* `execute(sql, params=())` returns rows as a list of dicts. There is no
  separate last-insert-id API: use `INSERT ... RETURNING id` instead.
* `batch(stmts)` runs `(sql, params)` pairs in one transaction, all or nothing.

Any SQL, HTTP or configuration error is raised as `DbError`.
"""

from __future__ import annotations

import base64
import os
import sqlite3
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlparse

import requests

HTTP_TIMEOUT = 30
DEFAULT_MIGRATIONS_DIR = Path("db/migrations")


class DbError(Exception):
    """Raised for any database, transport or configuration failure."""


class Db(Protocol):
    def execute(self, sql: str, params: Sequence | Mapping = ()) -> list[dict]: ...

    def batch(self, stmts: list[tuple[str, Sequence]]) -> None: ...


# ---------------------------------------------------------------------------
# Env / database guard
# ---------------------------------------------------------------------------


def _is_local_url(url: str) -> bool:
    return url.startswith("file:") or "://" not in url


def assert_db_matches_env(url: str, data_env: str | None, org: str | None) -> None:
    """Refuse to connect to a database that does not belong to `data_env`.

    Turso hosts look like `<db>-<org>.turso.io`. Production must hit
    `alt-cloud-<org>.` (the production database is `alt-cloud`), a preview must hit
    `alt-clouds-pv-`, and `file:` or bare paths are only allowed when `data_env` is
    unset, empty or `local`.
    For production and preview the scheme must be `libsql://` or `https://`
    (never plain `http://`) and the host must end with `.turso.io`.
    """
    env = (data_env or "").strip()
    if env in ("", "local"):
        return
    if env not in ("production", "preview"):
        raise DbError(f"Unknown DATA_ENV {env!r} (expected production, preview or local)")
    if _is_local_url(url):
        raise DbError(f"DATA_ENV={env} refuses a local database URL ({url!r})")
    parsed = urlparse(url)
    scheme = parsed.scheme.lower()
    if scheme not in ("libsql", "https"):
        raise DbError(f"DATA_ENV={env} requires a libsql:// or https:// URL, got {scheme}://")
    host = (parsed.hostname or "").lower()
    if not host.endswith(".turso.io"):
        raise DbError(f"DATA_ENV={env} requires a *.turso.io database host, got {host!r}")
    if env == "production":
        if not org:
            raise DbError("DATA_ENV=production requires TURSO_ORG")
        expected = f"alt-cloud-{org.strip().lower()}."
    else:
        expected = "alt-clouds-pv-"
    if not host.startswith(expected):
        raise DbError(
            f"DATA_ENV={env} requires a database host starting with {expected!r}, got {host!r}"
        )


# ---------------------------------------------------------------------------
# SQLite backend
# ---------------------------------------------------------------------------


class SqliteDb:
    def __init__(self, path: str):
        self._conn = sqlite3.connect(path, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys=ON")

    def execute(self, sql: str, params: Sequence | Mapping = ()) -> list[dict]:
        try:
            cur = self._conn.execute(sql, params)
            return [dict(r) for r in cur.fetchall()]
        except sqlite3.Error as exc:
            raise DbError(str(exc)) from exc

    def batch(self, stmts: list[tuple[str, Sequence]]) -> None:
        try:
            self._conn.execute("BEGIN")
            try:
                for sql, params in stmts:
                    self._conn.execute(sql, params)
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
            self._conn.execute("COMMIT")
        except sqlite3.Error as exc:
            raise DbError(str(exc)) from exc


# ---------------------------------------------------------------------------
# Hrana HTTP backend
# ---------------------------------------------------------------------------


def _encode_value(value: Any) -> dict:
    if value is None:
        return {"type": "null"}
    if isinstance(value, bool):
        return {"type": "integer", "value": str(int(value))}
    if isinstance(value, int):
        return {"type": "integer", "value": str(value)}
    if isinstance(value, float):
        return {"type": "float", "value": value}
    if isinstance(value, (bytes, bytearray)):
        return {"type": "blob", "base64": base64.b64encode(bytes(value)).decode("ascii")}
    return {"type": "text", "value": str(value)}


def _decode_value(value: dict) -> Any:
    kind = value.get("type")
    if kind == "null":
        return None
    if kind == "integer":
        return int(value["value"])
    if kind == "float":
        return float(value["value"])
    if kind == "blob":
        return base64.b64decode(value["base64"])
    return value.get("value")


def _encode_stmt(sql: str, params: Sequence | Mapping) -> dict:
    stmt: dict = {"sql": sql}
    if isinstance(params, Mapping):
        stmt["named_args"] = [{"name": k, "value": _encode_value(v)} for k, v in params.items()]
    else:
        stmt["args"] = [_encode_value(v) for v in params]
    return stmt


class HttpDb:
    def __init__(self, base_url: str, token: str | None = None):
        self.base_url = base_url.rstrip("/")
        self._token = token

    def _pipeline(self, requests_: list[dict]) -> list[dict]:
        headers = {"Content-Type": "application/json"}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        try:
            resp = requests.post(
                f"{self.base_url}/v2/pipeline",
                json={"requests": requests_ + [{"type": "close"}]},
                headers=headers,
                timeout=HTTP_TIMEOUT,
            )
        except requests.RequestException as exc:
            raise DbError(f"Turso request failed: {exc}") from exc
        if resp.status_code != 200:
            raise DbError(f"Turso HTTP {resp.status_code}: {resp.text[:300]}")
        try:
            results = resp.json()["results"]
        except (ValueError, KeyError) as exc:
            raise DbError(f"Unexpected Turso response: {resp.text[:300]}") from exc
        for item in results:
            if item.get("type") == "error":
                raise DbError(item.get("error", {}).get("message", "unknown Turso error"))
        return results

    def execute(self, sql: str, params: Sequence | Mapping = ()) -> list[dict]:
        results = self._pipeline([{"type": "execute", "stmt": _encode_stmt(sql, params)}])
        result = results[0]["response"]["result"]
        names = [c["name"] for c in result.get("cols", [])]
        return [dict(zip(names, (_decode_value(v) for v in row))) for row in result.get("rows", [])]

    def batch(self, stmts: list[tuple[str, Sequence]]) -> None:
        steps: list[dict] = [{"stmt": {"sql": "BEGIN"}}]
        for sql, params in stmts:
            steps.append(
                {
                    "stmt": _encode_stmt(sql, params),
                    "condition": {"type": "ok", "step": len(steps) - 1},
                }
            )
        commit = len(steps)
        steps.append({"stmt": {"sql": "COMMIT"}, "condition": {"type": "ok", "step": commit - 1}})
        steps.append(
            {
                "stmt": {"sql": "ROLLBACK"},
                "condition": {"type": "not", "cond": {"type": "ok", "step": commit}},
            }
        )
        results = self._pipeline([{"type": "batch", "batch": {"steps": steps}}])
        errors = results[0]["response"]["result"].get("step_errors", [])
        for err in errors[: commit + 1]:  # every step except the trailing ROLLBACK
            if err:
                raise DbError(err.get("message", "batch step failed"))


# ---------------------------------------------------------------------------
# Connection factory
# ---------------------------------------------------------------------------


def connect(url: str | None = None, token: str | None = None) -> Db:
    """Open a `Db` for `url` (default `$TURSO_DATABASE_URL`).

    Runs `assert_db_matches_env` first, using `$DATA_ENV` and `$TURSO_ORG`.
    """
    url = url or os.environ.get("TURSO_DATABASE_URL")
    if not url:
        raise DbError("No database URL: pass one or set TURSO_DATABASE_URL")
    assert_db_matches_env(url, os.environ.get("DATA_ENV"), os.environ.get("TURSO_ORG"))
    if _is_local_url(url):
        return SqliteDb(url[len("file:") :] if url.startswith("file:") else url)
    token = token or os.environ.get("TURSO_AUTH_TOKEN")
    if url.startswith("libsql://"):
        url = "https://" + url[len("libsql://") :]
    if not url.startswith(("http://", "https://")):
        raise DbError(f"Unsupported database URL scheme: {url!r}")
    return HttpDb(url, token)


# ---------------------------------------------------------------------------
# Migrations
# ---------------------------------------------------------------------------


def _split_statements(script: str) -> list[str]:
    """Split a SQL script into statements, ignoring `;` inside comments/strings."""
    stmts: list[str] = []
    buf = ""
    for line in script.splitlines(keepends=True):
        buf += line
        if sqlite3.complete_statement(buf):
            stmts.append(buf.strip())
            buf = ""
    if buf.strip():
        stmts.append(buf.strip())
    return [
        s
        for s in stmts
        if any(not ln.strip().startswith("--") and ln.strip() for ln in s.splitlines())
    ]


def _applied_versions(db: Db) -> set[str]:
    exists = db.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    )
    if not exists:
        return set()
    return {r["version"] for r in db.execute("SELECT version FROM schema_migrations")}


def apply_migrations(db: Db, migrations_dir: Path | str = DEFAULT_MIGRATIONS_DIR) -> list[str]:
    """Apply `NNNN_<name>.sql` files not yet recorded; return the versions applied now.

    Each migration runs in one atomic batch together with its
    `schema_migrations` row, so a failed migration leaves no trace. The first
    migration creates `schema_migrations` itself.
    """
    applied = _applied_versions(db)
    done: list[str] = []
    for path in sorted(Path(migrations_dir).glob("*.sql")):
        version = path.stem
        if version in applied:
            continue
        stmts: list[tuple[str, Sequence]] = [(s, ()) for s in _split_statements(path.read_text())]
        now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        stmts.append(
            ("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [version, now])
        )
        db.batch(stmts)
        done.append(version)
    return done
