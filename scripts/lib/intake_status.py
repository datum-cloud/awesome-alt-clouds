"""Intake status machine. Mirrored byte-for-byte in src/lib/intake/status.ts
(`tests/test_intake_status_sync.py` fails on drift)."""

from __future__ import annotations

TRANSITIONS: dict[str, frozenset[str]] = {
    "queued": frozenset({"evaluating", "failed"}),
    "evaluating": frozenset({"evaluated", "duplicate", "failed", "queued"}),
    "evaluated": frozenset({"approving", "rejected", "watchlisted", "queued"}),
    "approving": frozenset({"approved", "evaluated"}),
    "failed": frozenset({"queued"}),
    "approved": frozenset(),
    "rejected": frozenset(),
    "duplicate": frozenset(),
    "watchlisted": frozenset(),
}

STATUSES = tuple(TRANSITIONS)


def can_transition(src: str, dst: str) -> bool:
    return dst in TRANSITIONS.get(src, frozenset())
