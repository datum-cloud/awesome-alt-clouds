import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib.clouds_repo import (
    CloudRow,
    delete_cloud,
    from_entry,
    get_cloud,
    insert_cloud,
    list_clouds,
    to_entry,
    update_cloud,
    url_key,
    validate_new_cloud,
)
from lib.db import apply_migrations, connect
from lib.entry_format import Entry
from lib.taxonomy import INFRASTRUCTURE, SOVEREIGN, WORKLOAD

MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


def _row(name="Acme Cloud", url="https://acme.example/", **kw):
    defaults = dict(description="Hosts things.", score=3, category=INFRASTRUCTURE)
    defaults.update(kw)
    return CloudRow(name=name, url=url, **defaults)


def test_insert_and_get_roundtrip(db):
    row = _row(
        tags=("gpu", "open-source", "agent-native"), unverified=True, date_added="2026-01-02"
    )
    cloud_id = insert_cloud(db, row)

    got = get_cloud(db, url="https://acme.example/")
    assert got == CloudRow(
        name="Acme Cloud",
        url="https://acme.example/",
        description="Hosts things.",
        score=3,
        category=INFRASTRUCTURE,
        unverified=True,
        tags=("gpu", "open-source", "agent-native"),
        date_added="2026-01-02",
        id=cloud_id,
        slug="acme-cloud",
    )
    assert get_cloud(db, slug="acme-cloud") == got
    assert get_cloud(db, name="ACME cloud") == got
    assert get_cloud(db, slug="nope") is None


def test_get_cloud_requires_exactly_one_key(db):
    with pytest.raises(ValueError):
        get_cloud(db)
    with pytest.raises(ValueError):
        get_cloud(db, url="x", slug="y")


def test_insert_rejects_reserved_slug(db):
    with pytest.raises(ValueError, match="compare"):
        insert_cloud(db, _row(name="Compare", url="https://compare.example/"))
    assert list_clouds(db) == []


def test_insert_rejects_empty_slug(db):
    with pytest.raises(ValueError, match="slug"):
        insert_cloud(db, _row(name="!!!"))


def test_insert_rejects_unknown_category(db):
    with pytest.raises(ValueError, match="category"):
        insert_cloud(db, _row(category="Moon Clouds"))


def test_insert_rejects_invalid_tag(db):
    with pytest.raises(ValueError, match="not-a-tag"):
        insert_cloud(db, _row(tags=("gpu", "not-a-tag")))


def test_insert_rejects_bad_score(db):
    with pytest.raises(ValueError, match="score"):
        insert_cloud(db, _row(score=1))


def test_insert_rejects_duplicate_url(db):
    insert_cloud(db, _row())
    with pytest.raises(ValueError, match="url"):
        insert_cloud(db, _row(name="Other"))


@pytest.mark.parametrize(
    "variant",
    [
        "https://acme.example",
        "https://www.acme.example/",
        "http://ACME.example/",
        "https://acme.example//",
    ],
)
def test_insert_rejects_duplicate_url_after_normalizing(db, variant):
    insert_cloud(db, _row())
    with pytest.raises(ValueError, match="duplicate url"):
        insert_cloud(db, _row(name="Other", url=variant))


def test_different_path_is_not_a_duplicate(db):
    insert_cloud(db, _row(url="https://acme.example/gpu"))
    insert_cloud(db, _row(name="Other", url="https://acme.example/cpu"))


def test_claimed_urls_compare_normalized(db):
    with pytest.raises(ValueError, match="duplicate url"):
        validate_new_cloud(db, _row(), claimed_urls={"https://www.acme.example"})


def test_url_key():
    assert url_key("https://www.X.com/") == url_key("https://x.com") == "x.com"
    assert url_key("https://x.com/a/") == "x.com/a"
    assert url_key("x.com/a") == "x.com/a"


def test_taken_name_takes_the_slug_from_the_domain(db):
    insert_cloud(db, _row())
    other = _row(url="https://www.acme.ai/")
    assert validate_new_cloud(db, other) == "acme-ai"
    insert_cloud(db, other)
    assert validate_new_cloud(db, _row(url="https://acme.ai/gpu")) == "acme-ai-2"


def test_taken_name_on_a_non_latin_domain_uses_punycode(db):
    insert_cloud(db, _row())
    row = _row(url="https://пример.рф/")
    assert validate_new_cloud(db, row) == "xn-e1afmkfd-xn-p1ai"


def test_claimed_slugs_are_skipped(db):
    row = _row(url="https://acme.ai/")
    assert validate_new_cloud(db, row, claimed_slugs={"acme-cloud"}) == "acme-ai"


def test_list_orders_by_category_then_name_case_insensitive(db):
    insert_cloud(db, _row(name="zeta", url="https://z.example/", category=SOVEREIGN))
    insert_cloud(db, _row(name="beta", url="https://b.example/", category=INFRASTRUCTURE))
    insert_cloud(db, _row(name="Alpha", url="https://a.example/", category=INFRASTRUCTURE))
    insert_cloud(db, _row(name="Mid", url="https://m.example/", category=WORKLOAD))
    insert_cloud(
        db,
        _row(
            name="Alpha2",
            url="https://a2.example/",
            category=INFRASTRUCTURE,
            tags=("gpu", "open-source"),
        ),
    )

    rows = list_clouds(db)
    assert [r.name for r in rows] == ["Alpha", "Alpha2", "beta", "Mid", "zeta"]
    assert rows[1].tags == ("gpu", "open-source")
    assert rows[0].tags == ()


def test_update_replaces_tags(db):
    cloud_id = insert_cloud(db, _row(tags=("gpu", "open-source")))
    before = get_cloud(db, url="https://acme.example/")

    update_cloud(
        db,
        CloudRow(
            id=cloud_id,
            name="Acme Cloud",
            url="https://acme.example/",
            description="New text.",
            score=2,
            category=SOVEREIGN,
            tags=("owns-hardware", "gpu"),
            unverified=True,
        ),
    )
    after = get_cloud(db, url="https://acme.example/")
    assert after.tags == ("owns-hardware", "gpu")
    assert (after.description, after.score, after.category, after.unverified) == (
        "New text.",
        2,
        SOVEREIGN,
        True,
    )
    assert after.slug == before.slug


def test_update_rejects_invalid_and_missing(db):
    cloud_id = insert_cloud(db, _row())
    with pytest.raises(ValueError, match="bogus"):
        update_cloud(db, _row(id=cloud_id, tags=("bogus",)))
    with pytest.raises(ValueError, match="id"):
        update_cloud(db, _row())
    with pytest.raises(ValueError, match="999"):
        update_cloud(db, _row(id=999))


def test_delete_cascades_tags(db):
    cloud_id = insert_cloud(db, _row(tags=("gpu",)))
    delete_cloud(db, cloud_id)
    assert get_cloud(db, url="https://acme.example/") is None
    assert db.execute("select count(*) as n from cloud_tags") == [{"n": 0}]


def test_entry_conversion_roundtrip():
    entry = Entry("Acme", "https://a.example/", "Does x.", 2, True, ("gpu",))
    row = from_entry(entry, INFRASTRUCTURE, "2026-03-04")
    assert row == CloudRow(
        name="Acme",
        url="https://a.example/",
        description="Does x.",
        score=2,
        category=INFRASTRUCTURE,
        unverified=True,
        tags=("gpu",),
        date_added="2026-03-04",
    )
    assert to_entry(row) == entry


def test_validate_new_cloud_strict_text_rejects_readme_unsafe_values(tmp_path):
    from lib.clouds_repo import CloudRow, validate_new_cloud
    from lib.db import apply_migrations, connect
    from lib.taxonomy import INFRASTRUCTURE

    db = connect(f"file:{tmp_path}/s.db")
    apply_migrations(db, os.path.join(os.path.dirname(__file__), "..", "db", "migrations"))
    row = CloudRow(
        name="Foo](https://x.example) [Bar",
        url="https://acme.example/",
        description="d",
        score=3,
        category=INFRASTRUCTURE,
    )
    validate_new_cloud(db, row)  # default: legacy data stays importable
    with pytest.raises(ValueError):
        validate_new_cloud(db, row, strict_text=True)


def test_list_clouds_leaves_out_hidden_clouds_unless_asked(db):
    insert_cloud(db, _row())
    hidden_id = insert_cloud(db, _row(name="Beta Cloud", url="https://beta.example/"))
    db.execute("UPDATE clouds SET hidden = 1 WHERE id = ?", [hidden_id])
    # the public list and the audits never see an unpublished cloud...
    assert [c.name for c in list_clouds(db)] == ["Acme Cloud"]
    # ...but the duplicate check still does.
    assert sorted(c.name for c in list_clouds(db, include_hidden=True)) == [
        "Acme Cloud",
        "Beta Cloud",
    ]


def test_check_duplicates_sees_hidden_clouds():
    src = open(os.path.join(os.path.dirname(__file__), "..", "scripts", "check_duplicates.py")).read()
    assert "list_clouds(connect(), include_hidden=True)" in src
