"""Export, import and flip the status of a cloud profile in the database.

Usage:
  python scripts/profile_admin.py export <slug> [-o file]
  python scripts/profile_admin.py import <file> [--slug SLUG]
  python scripts/profile_admin.py set-status <slug> draft|reviewed

The database comes from $TURSO_DATABASE_URL (see scripts/lib/db.py). `import`
replaces any existing profile for the cloud; the slug defaults to the file stem.
Exits non-zero on any failure.
"""

import argparse
import os
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(__file__))

from lib.clouds_repo import get_cloud  # noqa: E402
from lib.db import DbError, connect  # noqa: E402
from lib.profiles_repo import (  # noqa: E402
    format_profile_md,
    get_profile,
    parse_profile_md,
    profile_from_frontmatter,
    set_status,
    upsert_profile,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    export = sub.add_parser("export", help="write a profile as MDX")
    export.add_argument("slug")
    export.add_argument("-o", "--output", help="output file (default: stdout)")

    imp = sub.add_parser("import", help="load a profile MDX file, replacing any existing one")
    imp.add_argument("file")
    imp.add_argument("--slug", help="cloud slug (default: the file name without extension)")

    status = sub.add_parser("set-status", help="mark a profile draft or reviewed")
    status.add_argument("slug")
    status.add_argument("status", choices=["draft", "reviewed"])
    return parser


def _require_cloud(db, slug: str):
    cloud = get_cloud(db, slug=slug)
    if cloud is None:
        raise ValueError(f"no cloud with slug {slug!r}")
    return cloud


def _export(db, args) -> None:
    profile = get_profile(db, _require_cloud(db, args.slug).id)
    if profile is None:
        raise ValueError(f"cloud {args.slug!r} has no profile")
    text = format_profile_md(profile)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(text)
    else:
        sys.stdout.write(text)


def _import(db, args) -> None:
    slug = args.slug or os.path.splitext(os.path.basename(args.file))[0]
    cloud = _require_cloud(db, slug)
    with open(args.file, encoding="utf-8") as fh:
        frontmatter, body = parse_profile_md(fh.read())
    upsert_profile(db, profile_from_frontmatter(cloud.id, frontmatter, body), overwrite=True)
    print(f"imported {slug}")


def _set_status(db, args) -> None:
    set_status(db, args.slug, args.status)
    print(f"{args.slug}: {args.status}")


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    handler = {"export": _export, "import": _import, "set-status": _set_status}[args.command]
    try:
        handler(connect(), args)
    except (DbError, ValueError, OSError, sqlite3.Error) as exc:
        print(f"profile_admin: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
