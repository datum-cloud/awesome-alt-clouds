"""Which path runs intake. The server publishes `settings.intake_runner` ('server' | 'actions');
while it says 'server' every Actions job exits without work, so exactly one runner is live."""

from __future__ import annotations

from lib.db import Db


def server_mode_active(db: Db) -> bool:
    """True only when the server has published `server`. A missing table (migration 0004 not
    applied yet) or no row means no server ever published, so the Actions path stays live."""
    try:
        rows = db.execute("SELECT value FROM settings WHERE key = 'intake_runner'")
    except Exception:
        return False
    return bool(rows) and rows[0]["value"] == "server"
