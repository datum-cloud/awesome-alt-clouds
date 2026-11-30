"""Repository for the `profiles` / `profile_updates` tables, plus the MDX
frontmatter codec used to import and export profiles.

Validation failures raise ValueError naming the reason; database failures
propagate as `lib.db.DbError`.
"""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Literal

import yaml

from lib.clouds_repo import get_cloud
from lib.db import Db

STATUSES = ("draft", "reviewed")
PRICING_MODELS = ("hourly", "monthly", "usage-based", "subscription", "mixed")

_PROFILE_COLUMNS = (
    "status, tagline, headquarters, founded_year, pricing_model, open_source, logo,"
    " regions, services, socials, body_md"
)
_NOW = "strftime('%Y-%m-%dT%H:%M:%SZ','now')"


@dataclass
class ProfileRow:
    cloud_id: int
    status: str = "draft"
    tagline: str | None = None
    headquarters: str | None = None
    founded_year: int | None = None
    pricing_model: str | None = None
    open_source: bool | None = None
    logo: str | None = None
    regions: list[str] = field(default_factory=list)
    services: list[str] = field(default_factory=list)
    socials: dict[str, str] = field(default_factory=dict)
    body_md: str = ""
    # Each update: {"date": "YYYY-MM-DD", "kind", "title", "body", optional "url"}.
    # Order is preserved (newest first, as authored).
    updates: list[dict] = field(default_factory=list)


def _iso_date(value) -> str:
    """Normalise a YAML date (date, datetime or string) to `YYYY-MM-DD`."""
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return str(value)


def _normalize_update(update: dict) -> dict:
    out = {
        "date": _iso_date(update["date"]),
        "kind": update["kind"],
        "title": update["title"],
        "body": update["body"],
    }
    if update.get("url"):
        out["url"] = update["url"]
    return out


def _validate(row: ProfileRow) -> None:
    if row.status not in STATUSES:
        raise ValueError(f"status must be one of {STATUSES}, got {row.status!r}")
    if row.pricing_model is not None and row.pricing_model not in PRICING_MODELS:
        raise ValueError(f"unknown pricing model {row.pricing_model!r}")


# ---------------------------------------------------------------------------
# Database access
# ---------------------------------------------------------------------------


def get_profile(db: Db, cloud_id: int) -> ProfileRow | None:
    rows = db.execute(f"SELECT {_PROFILE_COLUMNS} FROM profiles WHERE cloud_id = ?", [cloud_id])
    if not rows:
        return None
    r = rows[0]
    updates = []
    for u in db.execute(
        "SELECT date, kind, title, body, url FROM profile_updates WHERE cloud_id = ? ORDER BY id",
        [cloud_id],
    ):
        update = {k: u[k] for k in ("date", "kind", "title", "body")}
        if u["url"]:
            update["url"] = u["url"]
        updates.append(update)
    return ProfileRow(
        cloud_id=cloud_id,
        status=r["status"],
        tagline=r["tagline"],
        headquarters=r["headquarters"],
        founded_year=r["founded_year"],
        pricing_model=r["pricing_model"],
        open_source=None if r["open_source"] is None else bool(r["open_source"]),
        logo=r["logo"],
        regions=json.loads(r["regions"]),
        services=json.loads(r["services"]),
        socials=json.loads(r["socials"]),
        body_md=r["body_md"],
        updates=updates,
    )


def upsert_profile_stmts(
    row: ProfileRow, *, overwrite: bool = False, cloud_url: str | None = None
) -> list[tuple[str, Sequence]]:
    """Statements that write a profile and replace its updates.

    The cloud is `row.cloud_id`, or, when `cloud_url` is given, the cloud with
    that url, resolved inside the batch (so the profile can be written in the
    same batch that inserts a brand-new cloud; `row.cloud_id` is then ignored).
    With `overwrite=False` the statements leave an existing profile (and its
    updates) untouched. Validates `row` (ValueError); run in a single `Db.batch`.
    """
    _validate(row)
    if cloud_url is None:
        ref, ref_params = "?", [row.cloud_id]
    else:
        ref, ref_params = "(SELECT id FROM clouds WHERE url = ?)", [cloud_url]

    values = [
        row.status,
        row.tagline,
        row.headquarters,
        row.founded_year,
        row.pricing_model,
        None if row.open_source is None else int(row.open_source),
        row.logo,
        json.dumps(row.regions, ensure_ascii=False),
        json.dumps(row.services, ensure_ascii=False),
        json.dumps(row.socials, ensure_ascii=False),
        row.body_md,
    ]
    placeholders = ", ".join("?" * 11)
    insert = f"INSERT INTO profiles (cloud_id, {_PROFILE_COLUMNS}) VALUES ({ref}, {placeholders})"
    if overwrite:
        profile_stmt = (
            insert + " ON CONFLICT(cloud_id) DO UPDATE SET"
            " status = excluded.status, tagline = excluded.tagline,"
            " headquarters = excluded.headquarters, founded_year = excluded.founded_year,"
            " pricing_model = excluded.pricing_model, open_source = excluded.open_source,"
            " logo = excluded.logo, regions = excluded.regions, services = excluded.services,"
            f" socials = excluded.socials, body_md = excluded.body_md, updated_at = {_NOW}"
        )
    else:
        profile_stmt = insert + " ON CONFLICT(cloud_id) DO NOTHING"

    update_stmts: list[tuple[str, Sequence]] = []
    for update in map(_normalize_update, row.updates):
        columns = [
            update["date"],
            update["kind"],
            update["title"],
            update["body"],
            update.get("url"),
        ]
        if overwrite:
            sql = (
                "INSERT INTO profile_updates (cloud_id, date, kind, title, body, url)"
                f" VALUES ({ref}, ?, ?, ?, ?, ?)"
            )
            params = [*ref_params, *columns]
        else:
            # Evaluated before the profile row is written, so it sees "no profile yet".
            sql = (
                "INSERT INTO profile_updates (cloud_id, date, kind, title, body, url)"
                f" SELECT {ref}, ?, ?, ?, ?, ?"
                f" WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE cloud_id = {ref})"
            )
            params = [*ref_params, *columns, *ref_params]
        update_stmts.append((sql, params))

    profile = (profile_stmt, [*ref_params, *values])
    if overwrite:
        delete = (f"DELETE FROM profile_updates WHERE cloud_id = {ref}", ref_params)
        return [profile, delete, *update_stmts]
    return [*update_stmts, profile]


def upsert_profile(db: Db, row: ProfileRow, *, overwrite: bool = False) -> bool:
    """Write a profile and replace its updates in one batch.

    Returns False and writes nothing when a profile already exists for the cloud
    and `overwrite` is False (so a bot never reverts a maintainer's edits).
    """
    _validate(row)
    exists = bool(db.execute("SELECT 1 AS x FROM profiles WHERE cloud_id = ?", [row.cloud_id]))
    if exists and not overwrite:
        return False
    db.batch(upsert_profile_stmts(row, overwrite=overwrite))
    return True


def set_status(db: Db, slug: str, status: Literal["draft", "reviewed"]) -> None:
    """Flip a profile between draft and reviewed, resolving the cloud by slug."""
    if status not in STATUSES:
        raise ValueError(f"status must be one of {STATUSES}, got {status!r}")
    cloud = get_cloud(db, slug=slug)
    if cloud is None:
        raise ValueError(f"no cloud with slug {slug!r}")
    if get_profile(db, cloud.id) is None:
        raise ValueError(f"cloud {slug!r} has no profile")
    db.execute(
        f"UPDATE profiles SET status = ?, updated_at = {_NOW} WHERE cloud_id = ?",
        [status, cloud.id],
    )


# ---------------------------------------------------------------------------
# MDX frontmatter codec
# ---------------------------------------------------------------------------

_FRONTMATTER = re.compile(r"\A---[ \t]*\n(.*?)^---[ \t]*(?:\n|\Z)(.*)\Z", re.DOTALL | re.MULTILINE)


class _Dumper(yaml.SafeDumper):
    """Indent block sequences under their key, like the hand-written MDX files."""

    def increase_indent(self, flow=False, indentless=False):
        return super().increase_indent(flow, False)


def parse_profile_md(text: str) -> tuple[dict, str]:
    """Split a profile file into (frontmatter dict, body). Body ends in one newline."""
    m = _FRONTMATTER.match(text)
    if not m:
        raise ValueError("profile has no YAML frontmatter")
    frontmatter = yaml.safe_load(m.group(1)) or {}
    if not isinstance(frontmatter, dict):
        raise ValueError("profile frontmatter must be a mapping")
    body = m.group(2).strip("\n")
    return frontmatter, body + "\n" if body else ""


def profile_from_frontmatter(cloud_id: int, frontmatter: dict, body: str) -> ProfileRow:
    """Build a ProfileRow from parsed frontmatter + body (MDX keys are camelCase)."""
    fm = frontmatter
    founded = fm.get("foundedYear")
    return ProfileRow(
        cloud_id=cloud_id,
        status=fm.get("status") or "draft",
        tagline=fm.get("tagline"),
        headquarters=fm.get("headquarters"),
        founded_year=None if founded is None else int(founded),
        pricing_model=fm.get("pricingModel"),
        open_source=fm.get("openSource"),
        logo=fm.get("logo"),
        regions=list(fm.get("regions") or []),
        services=list(fm.get("services") or []),
        socials=dict(fm.get("socials") or {}),
        body_md=body,
        updates=[_normalize_update(u) for u in fm.get("updates") or []],
    )


def format_profile_md(row: ProfileRow) -> str:
    """Render a profile as MDX: frontmatter in the canonical key order, then the body."""
    candidates = [
        ("status", row.status),
        ("tagline", row.tagline),
        ("headquarters", row.headquarters),
        ("foundedYear", row.founded_year),
        ("pricingModel", row.pricing_model),
        ("openSource", row.open_source),
        ("logo", row.logo),
        ("regions", row.regions),
        ("services", row.services),
        ("socials", row.socials),
        ("updates", [_normalize_update(u) for u in row.updates]),
    ]
    frontmatter = {k: v for k, v in candidates if v is not None and v != [] and v != {}}
    dumped = yaml.dump(
        frontmatter,
        Dumper=_Dumper,
        sort_keys=False,
        allow_unicode=True,
        default_flow_style=False,
        width=1000,
    )
    text = f"---\n{dumped}---\n"
    body = row.body_md.strip("\n")
    return f"{text}\n{body}\n" if body else text
