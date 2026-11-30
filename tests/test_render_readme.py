import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from import_to_turso import import_clouds
from lib.clouds_repo import CloudRow, insert_cloud
from lib.db import apply_migrations, connect
from lib.taxonomy import INFRASTRUCTURE, SERVICE, VERTICAL, WORKLOAD
from render_readme import RenderRefused, render_readme

ROOT = Path(__file__).resolve().parent.parent
README = ROOT / "README.md"
MIGRATIONS = str(ROOT / "db" / "migrations")


def _make_db(path, monkeypatch=None):
    conn = connect(f"file:{path}")
    apply_migrations(conn, MIGRATIONS)
    return conn


@pytest.fixture
def clean_env(monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)


@pytest.fixture
def db(tmp_path, clean_env):
    return _make_db(tmp_path / "t.db")


@pytest.fixture(scope="module")
def readme_db(tmp_path_factory):
    saved = {
        k: os.environ.pop(k, None)
        for k in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN")
    }
    try:
        conn = _make_db(tmp_path_factory.mktemp("golden") / "g.db")
        import_clouds(conn, README)
        yield conn
    finally:
        for k, v in saved.items():
            if v is not None:
                os.environ[k] = v


TEMPLATE = """# Title

## Contents

- stuff

## Infrastructure Clouds

Prose about infra.

* 🟢 [Alpha](https://alpha.example/) - Old alpha.
* 🟢 [Zed](https://zed.example/) - Old zed.

## Workload Clouds

Prose about workload.

## Vertical Clouds

Prose about vertical.

* 🟢 [Gone](https://gone.example/) - Removed from DB.

## Contributing

Bye.
"""


def _add(db, name, url, category, **kw):
    insert_cloud(
        db,
        CloudRow(name=name, url=url, description="Does things.", score=3, category=category, **kw),
    )


def test_readme_roundtrip_is_byte_identical(readme_db):
    original = README.read_text(encoding="utf-8")
    assert render_readme(readme_db, original) == original


def test_readme_new_entry_sorted_case_insensitive(db):
    _add(db, "alpha", "https://alpha.example/", INFRASTRUCTURE)
    _add(db, "Zed", "https://zed.example/", INFRASTRUCTURE)
    _add(db, "Beta", "https://beta.example/", INFRASTRUCTURE)
    out = render_readme(db, TEMPLATE)
    lines = out.splitlines()
    bullets = [line for line in lines if line.startswith("* ")][:3]
    assert [b.split("]")[0] for b in bullets] == ["* 🟢 [alpha", "* 🟢 [Beta", "* 🟢 [Zed"]


def test_readme_unverified_badge_and_tags(db):
    _add(
        db,
        "Tagged",
        "https://tagged.example/",
        INFRASTRUCTURE,
        unverified=True,
        tags=("gpu", "open-source"),
    )
    out = render_readme(db, TEMPLATE, max_drop=1.0)
    assert (
        "* 🟢🔵 [Tagged](https://tagged.example/) - Does things. <!-- tags: gpu, open-source -->"
        in out
    )


def test_readme_keeps_prose_and_other_sections(db):
    _add(db, "Alpha", "https://alpha.example/", INFRASTRUCTURE)
    out = render_readme(db, TEMPLATE, max_drop=1.0)
    for kept in ("Prose about infra.", "Prose about workload.", "## Contents", "- stuff", "Bye."):
        assert kept in out
    assert "Old zed" not in out
    assert "Removed from DB" not in out
    assert out.endswith("Bye.\n")


def test_readme_inserts_bullets_into_section_without_any(db):
    _add(db, "Wl", "https://wl.example/", WORKLOAD)
    out = render_readme(db, TEMPLATE, max_drop=1.0)
    assert (
        "Prose about workload.\n\n* 🟢 [Wl](https://wl.example/) - Does things.\n\n## Vertical"
        in out
    )


def test_readme_empty_category_removes_bullets(db):
    _add(db, "Wl", "https://wl.example/", WORKLOAD)
    out = render_readme(db, TEMPLATE, max_drop=1.0)
    assert "Old alpha" not in out
    assert "Removed from DB" not in out
    assert "Prose about vertical." in out


def test_readme_refuses_empty_db(db):
    with pytest.raises(RenderRefused, match="0 clouds"):
        render_readme(db, TEMPLATE, max_drop=1.0)


def _big_template(n):
    bullets = "\n".join(
        f"* 🟢 [Cloud{i:02d}](https://c{i:02d}.example/) - Does things." for i in range(n)
    )
    return f"# T\n\n## Infrastructure Clouds\n\n{bullets}\n\n## Contributing\n\nBye.\n"


def test_readme_refuses_large_drop(db):
    template = _big_template(20)
    for i in range(17):  # 3 of 20 gone = 15% drop
        _add(db, f"Cloud{i:02d}", f"https://c{i:02d}.example/", INFRASTRUCTURE)
    with pytest.raises(RenderRefused, match="20 to 17"):
        render_readme(db, template)


def test_readme_allows_removing_one_entry(db):
    template = _big_template(20)
    for i in range(19):
        _add(db, f"Cloud{i:02d}", f"https://c{i:02d}.example/", INFRASTRUCTURE)
    out = render_readme(db, template)
    assert "Cloud19" not in out
    assert "Cloud18" in out


def test_readme_main_refuses_without_writing(tmp_path, clean_env, monkeypatch):
    import render_readme as mod

    path = tmp_path / "README.md"
    path.write_text(TEMPLATE, encoding="utf-8")
    empty = _make_db(tmp_path / "empty.db")
    monkeypatch.setattr(mod, "connect", lambda: empty)
    monkeypatch.setattr(sys, "argv", ["render_readme.py", str(path)])
    assert mod.main() == 1
    assert path.read_text(encoding="utf-8") == TEMPLATE


def test_readme_is_idempotent(db):
    _add(db, "Alpha", "https://alpha.example/", INFRASTRUCTURE)
    _add(db, "Svc", "https://svc.example/", SERVICE)
    _add(db, "Vert", "https://vert.example/", VERTICAL)
    once = render_readme(db, TEMPLATE, max_drop=1.0)
    assert render_readme(db, once) == once
