import glob
import os
import sys
from datetime import date, datetime

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import profile_admin
from lib.clouds_repo import CloudRow, get_cloud, insert_cloud
from lib.db import apply_migrations, connect
from lib.profiles_repo import (
    ProfileRow,
    format_profile_md,
    get_profile,
    parse_profile_md,
    profile_from_frontmatter,
    set_status,
    upsert_profile,
)
from lib.taxonomy import INFRASTRUCTURE

ROOT = os.path.join(os.path.dirname(__file__), "..")
MIGRATIONS = os.path.abspath(os.path.join(ROOT, "db", "migrations"))
FIXTURES = os.path.join(os.path.dirname(__file__), "fixtures", "turso", "profiles")
REAL_PROFILES = os.path.join(ROOT, "src", "content", "clouds")


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


@pytest.fixture
def cloud_id(db):
    return insert_cloud(
        db,
        CloudRow(
            name="Acme Cloud",
            url="https://acme.example/",
            description="Hosts things.",
            score=3,
            category=INFRASTRUCTURE,
        ),
    )


def _update(**kw):
    base = dict(date="2026-03-14", kind="launch", title="GA", body="It shipped.")
    base.update(kw)
    return base


def test_get_profile_missing(db, cloud_id):
    assert get_profile(db, cloud_id) is None


def test_upsert_and_get_roundtrip(db, cloud_id):
    row = ProfileRow(
        cloud_id=cloud_id,
        status="reviewed",
        tagline="Fast.",
        headquarters="Berlin",
        founded_year=2021,
        pricing_model="hourly",
        open_source=False,
        logo="/logo.svg",
        regions=["EU"],
        services=["Compute", "Storage"],
        socials={"x": "https://x.com/acme", "discord": "https://discord.gg/acme"},
        body_md="## Hi\n",
        updates=[_update(url="https://acme.example/ga"), _update(date="2026-01-01", title="Old")],
    )
    assert upsert_profile(db, row) is True
    assert get_profile(db, cloud_id) == row


def test_open_source_tristate(db, cloud_id):
    upsert_profile(db, ProfileRow(cloud_id=cloud_id))
    assert get_profile(db, cloud_id).open_source is None
    upsert_profile(db, ProfileRow(cloud_id=cloud_id, open_source=True), overwrite=True)
    assert get_profile(db, cloud_id).open_source is True


def test_upsert_profile_does_not_overwrite_by_default(db, cloud_id):
    upsert_profile(db, ProfileRow(cloud_id=cloud_id, status="reviewed", tagline="Mine"))

    written = upsert_profile(
        db, ProfileRow(cloud_id=cloud_id, status="draft", tagline="Bot", updates=[_update()])
    )

    assert written is False
    got = get_profile(db, cloud_id)
    assert got.status == "reviewed"
    assert got.tagline == "Mine"
    assert got.updates == []


def test_upsert_overwrite_replaces_updates(db, cloud_id):
    upsert_profile(
        db, ProfileRow(cloud_id=cloud_id, updates=[_update(title="A"), _update(title="B")])
    )

    written = upsert_profile(
        db, ProfileRow(cloud_id=cloud_id, updates=[_update(title="C")]), overwrite=True
    )

    assert written is True
    assert [u["title"] for u in get_profile(db, cloud_id).updates] == ["C"]
    assert db.execute("SELECT count(*) AS n FROM profile_updates")[0]["n"] == 1


def test_upsert_rejects_bad_values(db, cloud_id):
    with pytest.raises(ValueError, match="status"):
        upsert_profile(db, ProfileRow(cloud_id=cloud_id, status="published"))
    with pytest.raises(ValueError, match="pricing"):
        upsert_profile(db, ProfileRow(cloud_id=cloud_id, pricing_model="free"))
    assert get_profile(db, cloud_id) is None


def test_set_status(db, cloud_id):
    upsert_profile(db, ProfileRow(cloud_id=cloud_id, status="draft", tagline="Keep"))

    set_status(db, "acme-cloud", "reviewed")
    assert get_profile(db, cloud_id).status == "reviewed"
    assert get_profile(db, cloud_id).tagline == "Keep"

    set_status(db, "acme-cloud", "draft")
    assert get_profile(db, cloud_id).status == "draft"


def test_set_status_errors(db, cloud_id):
    with pytest.raises(ValueError, match="no cloud"):
        set_status(db, "nope", "reviewed")
    with pytest.raises(ValueError, match="no profile"):
        set_status(db, "acme-cloud", "reviewed")
    with pytest.raises(ValueError, match="status"):
        set_status(db, "acme-cloud", "published")


def test_deleting_cloud_cascades_profile(db, cloud_id):
    upsert_profile(db, ProfileRow(cloud_id=cloud_id, updates=[_update()]))
    db.execute("DELETE FROM clouds WHERE id = ?", [cloud_id])
    assert db.execute("SELECT count(*) AS n FROM profiles")[0]["n"] == 0
    assert db.execute("SELECT count(*) AS n FROM profile_updates")[0]["n"] == 0


# --- MDX codec -------------------------------------------------------------


def _normalized(frontmatter: dict) -> dict:
    """What a frontmatter dict looks like after a trip through ProfileRow."""

    def clean(value):
        if isinstance(value, datetime):
            return value.date().isoformat()
        if isinstance(value, date):
            return value.isoformat()
        if isinstance(value, dict):
            return {k: clean(v) for k, v in value.items()}
        if isinstance(value, list):
            return [clean(v) for v in value]
        return value

    return {k: clean(v) for k, v in frontmatter.items() if v is not None and v not in ([], {})}


def _assert_roundtrip(text: str) -> None:
    frontmatter, body = parse_profile_md(text)
    row = profile_from_frontmatter(1, frontmatter, body)
    frontmatter2, body2 = parse_profile_md(format_profile_md(row))
    assert frontmatter2 == _normalized(frontmatter)
    assert body2 == body


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


@pytest.mark.parametrize(
    "path", sorted(glob.glob(os.path.join(FIXTURES, "*.mdx"))), ids=os.path.basename
)
def test_profile_md_roundtrip(path):
    _assert_roundtrip(_read(path))


def test_roundtrip_fixtures_cover_the_field_variety():
    parsed = [parse_profile_md(_read(p))[0] for p in glob.glob(os.path.join(FIXTURES, "*.mdx"))]
    assert len(parsed) >= 6
    assert {fm.get("pricingModel") for fm in parsed} >= {
        "hourly", "monthly", "usage-based", "subscription", "mixed",
    }  # fmt: skip
    for key in ("socials", "regions", "services", "openSource", "foundedYear", "logo", "updates"):
        assert any(key in fm for fm in parsed), key
    assert any("socials" not in fm or not fm["socials"] for fm in parsed)
    updates = [u for fm in parsed for u in fm.get("updates", [])]
    assert any("url" in u for u in updates) and any("url" not in u for u in updates)


def test_profile_md_roundtrip_all_real_profiles():
    paths = sorted(glob.glob(os.path.join(REAL_PROFILES, "*.mdx")))
    if not paths:
        pytest.skip("src/content/clouds does not exist")
    for path in paths:
        try:
            _assert_roundtrip(_read(path))
        except AssertionError as exc:  # name the offending file
            raise AssertionError(f"{path}: {exc}") from exc


def test_updates_dates_are_iso_strings_in_the_db(db, cloud_id):
    text = _read(os.path.join(FIXTURES, "example-updates.mdx"))
    frontmatter, body = parse_profile_md(text)
    assert isinstance(frontmatter["updates"][0]["date"], date)  # YAML parsed a real date

    upsert_profile(db, profile_from_frontmatter(cloud_id, frontmatter, body))

    updates = get_profile(db, cloud_id).updates
    assert [u["date"] for u in updates] == ["2026-03-14", "2026-01-09"]
    assert updates[0]["url"] == "https://example.test/blog/gpu-ga"
    assert "url" not in updates[1]


def test_format_orders_keys_and_omits_empty():
    row = ProfileRow(
        cloud_id=1,
        tagline="T",
        founded_year=2020,
        pricing_model="mixed",
        open_source=True,
        services=["a"],
        socials={"x": "https://x.com/a"},
        body_md="Body\n",
    )
    text = format_profile_md(row)
    assert text == (
        "---\nstatus: draft\ntagline: T\nfoundedYear: 2020\npricingModel: mixed\n"
        "openSource: true\nservices:\n  - a\nsocials:\n  x: https://x.com/a\n---\n\nBody\n"
    )


def test_parse_profile_md_requires_frontmatter():
    with pytest.raises(ValueError, match="frontmatter"):
        parse_profile_md("# Just a body\n")


# --- CLI -------------------------------------------------------------------


@pytest.fixture
def cli_db(db, cloud_id, tmp_path, monkeypatch):
    monkeypatch.setenv("TURSO_DATABASE_URL", f"file:{tmp_path}/t.db")
    return db


def test_cli_import_export_set_status(cli_db, tmp_path, capsys):
    src = os.path.join(FIXTURES, "example-updates.mdx")
    copy = tmp_path / "acme-cloud.mdx"  # slug comes from the file stem
    copy.write_text(_read(src), encoding="utf-8")

    assert profile_admin.main(["import", str(copy)]) == 0
    cloud = get_cloud(cli_db, slug="acme-cloud")
    assert get_profile(cli_db, cloud.id).status == "reviewed"

    assert profile_admin.main(["set-status", "acme-cloud", "draft"]) == 0
    assert get_profile(cli_db, cloud.id).status == "draft"

    out_file = tmp_path / "out.mdx"
    assert profile_admin.main(["export", "acme-cloud", "-o", str(out_file)]) == 0
    exported = parse_profile_md(out_file.read_text(encoding="utf-8"))
    assert exported[0]["status"] == "draft"
    assert exported[1] == parse_profile_md(_read(src))[1]

    capsys.readouterr()
    assert profile_admin.main(["export", "acme-cloud"]) == 0
    assert capsys.readouterr().out == out_file.read_text(encoding="utf-8")


def test_cli_import_slug_flag_and_errors(cli_db, tmp_path, capsys):
    f = tmp_path / "whatever.mdx"
    f.write_text(_read(os.path.join(FIXTURES, "codev.mdx")), encoding="utf-8")
    assert profile_admin.main(["import", str(f)]) == 1  # no cloud "whatever"
    assert profile_admin.main(["import", str(f), "--slug", "acme-cloud"]) == 0
    assert profile_admin.main(["export", "missing"]) == 1
    assert "no cloud" in capsys.readouterr().err
