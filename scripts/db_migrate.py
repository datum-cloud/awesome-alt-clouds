"""Apply pending db/migrations/*.sql to the database in $TURSO_DATABASE_URL.

Usage: python scripts/db_migrate.py
Prints each applied version, or "up to date". Exits non-zero on failure.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from lib.db import DbError, apply_migrations, connect  # noqa: E402

MIGRATIONS_DIR = os.path.join(os.path.dirname(__file__), "..", "db", "migrations")


def main() -> int:
    try:
        applied = apply_migrations(connect(), MIGRATIONS_DIR)
    except DbError as exc:
        print(f"Migration failed: {exc}", file=sys.stderr)
        return 1
    if applied:
        for version in applied:
            print(f"applied {version}")
    else:
        print("up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main())
