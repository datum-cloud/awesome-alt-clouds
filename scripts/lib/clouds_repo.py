"""Repository for the `clouds` / `cloud_tags` tables.

Validation failures raise ValueError naming the reason; database failures
propagate as `lib.db.DbError`.
"""

from collections.abc import Collection, Sequence
from dataclasses import dataclass
from urllib.parse import urlparse

from lib.db import Db
from lib.entry_format import Entry, invalid_tags
from lib.readme_text import clean_text, clean_url
from lib.slugify import RESERVED_SLUGS, slugify
from lib.taxonomy import CATEGORIES

_COLUMNS = "id, slug, name, url, description, score, unverified, category, date_added"


@dataclass
class CloudRow:
    name: str
    url: str
    description: str
    score: int
    category: str
    unverified: bool = False
    tags: tuple[str, ...] = ()
    date_added: str | None = None
    id: int | None = None
    slug: str | None = None


def _validate_fields(row: CloudRow) -> None:
    if row.category not in CATEGORIES:
        raise ValueError(f"unknown category {row.category!r}")
    bad = invalid_tags(row.tags)
    if bad:
        raise ValueError(f"invalid tags: {', '.join(bad)}")
    if row.score not in (2, 3):
        raise ValueError(f"score must be 2 or 3, got {row.score!r}")


def _tag_params(tags: tuple[str, ...]) -> list[tuple[str, int]]:
    return [(tag, position) for position, tag in enumerate(tags)]


def _hydrate(rows: list[dict], tags_by_id: dict[int, list[str]]) -> list[CloudRow]:
    return [
        CloudRow(
            id=r["id"],
            slug=r["slug"],
            name=r["name"],
            url=r["url"],
            description=r["description"],
            score=r["score"],
            unverified=bool(r["unverified"]),
            category=r["category"],
            date_added=r["date_added"],
            tags=tuple(tags_by_id.get(r["id"], ())),
        )
        for r in rows
    ]


def _tags_for(db: Db, cloud_id: int | None = None) -> dict[int, list[str]]:
    sql = "SELECT cloud_id, tag FROM cloud_tags"
    params: list = []
    if cloud_id is not None:
        sql += " WHERE cloud_id = ?"
        params.append(cloud_id)
    out: dict[int, list[str]] = {}
    for r in db.execute(sql + " ORDER BY cloud_id, position", params):
        out.setdefault(r["cloud_id"], []).append(r["tag"])
    return out


def list_clouds(db: Db, *, include_hidden: bool = False) -> list[CloudRow]:
    """Published clouds (all with include_hidden=True, for duplicate checks), ordered by
    taxonomy category order, then case-insensitive name. Mirrors loadClouds in
    src/lib/data/clouds.ts."""
    where = "" if include_hidden else " WHERE hidden = 0"
    rows = db.execute(f"SELECT {_COLUMNS} FROM clouds{where} ORDER BY lower(name), id")
    order = {c: i for i, c in enumerate(CATEGORIES)}
    rows.sort(key=lambda r: order.get(r["category"], len(order)))  # stable
    return _hydrate(rows, _tags_for(db))


def get_cloud(
    db: Db, *, url: str | None = None, slug: str | None = None, name: str | None = None
) -> CloudRow | None:
    given = {k: v for k, v in (("url", url), ("slug", slug), ("name", name)) if v is not None}
    if len(given) != 1:
        raise ValueError("get_cloud needs exactly one of url, slug, name")
    ((key, value),) = given.items()
    where = "lower(name) = lower(?)" if key == "name" else f"{key} = ?"
    rows = db.execute(f"SELECT {_COLUMNS} FROM clouds WHERE {where} ORDER BY id LIMIT 1", [value])
    if not rows:
        return None
    return _hydrate(rows, _tags_for(db, rows[0]["id"]))[0]


def url_key(url: str) -> str:
    """Duplicate-detection key for a cloud URL: lowercase host without `www.`
    plus the path without trailing slashes (scheme, port, query and fragment
    ignored). `https://www.x.com/` and `http://x.com` both give `x.com`.

    Same host rule as `check_duplicates.normalize_domain` (not imported from
    there: check_duplicates imports this module), but the path is kept, since
    two clouds can share a domain under different paths.
    """
    raw = url.strip().lower()
    if "://" not in raw:
        raw = "https://" + raw
    parsed = urlparse(raw)
    host = parsed.hostname or ""
    if host.startswith("www."):
        host = host[4:]
    return host + parsed.path.rstrip("/")


def validate_new_cloud(
    db: Db,
    row: CloudRow,
    *,
    claimed_urls: Collection[str] = (),
    claimed_slugs: Collection[str] = (),
    strict_text: bool = False,
) -> str:
    """Check that `row` can be inserted as a new cloud and return its slug.

    Raises ValueError naming the reason. `claimed_urls` / `claimed_slugs` are
    values already reserved by other rows of the same pending batch, so a batch
    can be validated as a whole before anything is written.

    `strict_text` additionally requires README-safe name/description/url
    (`lib.readme_text`); new writers pass it, legacy imports do not.
    """
    _validate_fields(row)
    if strict_text:
        clean_text("name", row.name)
        clean_text("description", row.description)
        clean_url(row.url)
    slug = row.slug or slugify(row.name)
    if not slug:
        raise ValueError(f"name {row.name!r} produces an empty slug")
    if slug in RESERVED_SLUGS:
        raise ValueError(f"slug {slug!r} is reserved")
    key = url_key(row.url)
    taken = {url_key(u) for u in claimed_urls}
    taken.update(url_key(r["url"]) for r in db.execute("SELECT url FROM clouds"))
    if key in taken:
        raise ValueError(f"duplicate url {row.url!r}")
    used = set(claimed_slugs)
    used.update(r["slug"] for r in db.execute("SELECT slug FROM clouds"))
    if row.slug and row.slug in used:
        raise ValueError(f"duplicate slug {row.slug!r}")
    return _free_slug(slug, row.url, used)


def _free_slug(slug: str, url: str, used: Collection[str]) -> str:
    """Two providers can share a name (particle.io and particle.ai). The later one gets
    its slug from its domain, then a number. Mirrored by `freeSlug` in
    src/lib/intake/approve/cloud-stmts.ts."""
    if slug not in used:
        return slug
    # Punycode, as the TS URL parser gives it: a non-Latin host would slugify to "".
    base = slugify(url_key(url).split("/")[0].encode("idna").decode())
    candidate = base
    n = 2
    while candidate in used or candidate in RESERVED_SLUGS:
        candidate = f"{base}-{n}"
        n += 1
    return candidate


def insert_cloud_stmts(row: CloudRow, slug: str) -> list[tuple[str, Sequence]]:
    """Statements that insert a cloud and its tags (tags resolve the id by url).

    Run them in a single `Db.batch`, ideally after `validate_new_cloud`.
    """
    stmts: list[tuple[str, Sequence]] = [
        (
            "INSERT INTO clouds"
            " (slug, name, url, description, score, unverified, category, date_added)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                slug,
                row.name,
                row.url,
                row.description,
                row.score,
                int(row.unverified),
                row.category,
                row.date_added,
            ],
        )
    ]
    for tag, position in _tag_params(row.tags):
        stmts.append(
            (
                "INSERT INTO cloud_tags (cloud_id, tag, position)"
                " VALUES ((SELECT id FROM clouds WHERE url = ?), ?, ?)",
                [row.url, tag, position],
            )
        )
    return stmts


def insert_cloud(db: Db, row: CloudRow) -> int:
    """Validate and insert a cloud with its tags atomically; returns the new id."""
    slug = validate_new_cloud(db, row)
    db.batch(insert_cloud_stmts(row, slug))
    return db.execute("SELECT id FROM clouds WHERE url = ?", [row.url])[0]["id"]


def update_cloud_stmts(row: CloudRow) -> list[tuple[str, Sequence]]:
    """Validated statements that update a cloud by `row.id` (replacing its tags, bumping
    updated_at). Raises ValueError for invalid values; run them in one `Db.batch`."""
    if row.id is None:
        raise ValueError("update_cloud needs row.id")
    _validate_fields(row)
    stmts: list[tuple[str, Sequence]] = [
        (
            "UPDATE clouds SET name = ?, url = ?, description = ?, score = ?, unverified = ?,"
            " category = ?, date_added = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')"
            " WHERE id = ?",
            [
                row.name,
                row.url,
                row.description,
                row.score,
                int(row.unverified),
                row.category,
                row.date_added,
                row.id,
            ],
        ),
        ("DELETE FROM cloud_tags WHERE cloud_id = ?", [row.id]),
    ]
    for tag, position in _tag_params(row.tags):
        stmts.append(
            (
                "INSERT INTO cloud_tags (cloud_id, tag, position) VALUES (?, ?, ?)",
                [row.id, tag, position],
            )
        )
    return stmts


def graduate_cloud_stmts(
    cloud_id: int, *, score: int, category: str, tags: tuple[str, ...]
) -> list[tuple[str, Sequence]]:
    """Statements that graduate a cloud: a NARROW update of only score, category and the
    `unverified` flag (plus its tags), never rewriting name/url/description/date_added, so a
    concurrent edit of those columns is not lost. The UPDATE only matches while the cloud is
    still `unverified = 1`; if it did not (already graduated, or deleted) the guard insert
    violates `cloud_tags.cloud_id NOT NULL` and aborts the WHOLE batch, so put these after a
    strict transition in one `Db.batch`. Raises ValueError for invalid values."""
    _validate_fields(
        CloudRow(
            name="-", url="-", description="-", score=score, category=category, tags=tuple(tags)
        )
    )
    stmts: list[tuple[str, Sequence]] = [
        (
            "UPDATE clouds SET score = ?, unverified = 0, category = ?,"
            " updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? AND unverified = 1",
            [score, category, cloud_id],
        ),
        (
            "INSERT INTO cloud_tags (cloud_id, tag, position) SELECT NULL, 'guard', 0"
            " WHERE changes() = 0",
            [],
        ),
        ("DELETE FROM cloud_tags WHERE cloud_id = ?", [cloud_id]),
    ]
    for tag, position in _tag_params(tuple(tags)):
        stmts.append(
            (
                "INSERT INTO cloud_tags (cloud_id, tag, position) VALUES (?, ?, ?)",
                [cloud_id, tag, position],
            )
        )
    return stmts


def update_cloud(db: Db, row: CloudRow) -> None:
    """Update a cloud by `row.id`, replacing its tags and bumping updated_at. Slug is kept."""
    stmts = update_cloud_stmts(row)
    if not db.execute("SELECT 1 AS x FROM clouds WHERE id = ?", [row.id]):
        raise ValueError(f"no cloud with id {row.id}")
    db.batch(stmts)


def delete_cloud(db: Db, cloud_id: int) -> None:
    """Delete a cloud; tags (and profile rows) cascade."""
    db.execute("DELETE FROM clouds WHERE id = ?", [cloud_id])


def to_entry(row: CloudRow) -> Entry:
    return Entry(row.name, row.url, row.description, row.score, row.unverified, tuple(row.tags))


def from_entry(entry: Entry, category: str, date_added: str | None) -> CloudRow:
    return CloudRow(
        name=entry.name,
        url=entry.url,
        description=entry.description,
        score=entry.score,
        category=category,
        unverified=entry.unverified,
        tags=tuple(entry.tags),
        date_added=date_added,
    )
