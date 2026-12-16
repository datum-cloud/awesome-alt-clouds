"""The golden fixtures the TypeScript port is replayed against still equal what the Python
code produces, so a change to the Python code cannot leave them stale."""

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import record_eval_fixtures as rec  # noqa: E402

CASES = sorted((rec.ROOT / "inputs").glob("*.json"))


@pytest.fixture(autouse=True)
def _restore_evaluate_submission(monkeypatch):
    """The recorder replaces network functions on the module; undo that after each test."""
    for name in ("fetch_page", "_probe_url", "safe_head", "assert_public_url", "ANTHROPIC_API_KEY"):
        monkeypatch.setattr(rec.es, name, getattr(rec.es, name))
    monkeypatch.setitem(sys.modules, "anthropic", sys.modules.get("anthropic"))


def test_there_are_recorded_cases():
    assert len(CASES) >= 13


@pytest.mark.parametrize("path", CASES, ids=lambda p: Path(p).stem)
def test_fixture_matches_the_python_heuristics(path):
    recorded = json.loads((rec.ROOT / path.name).read_text())
    assert rec.record(json.loads(path.read_text())) == recorded


def test_golden_fixtures_match_the_python_code():
    recorded = {p.stem: json.loads(p.read_text()) for p in sorted(rec.GOLDEN.glob("*.json"))}
    assert set(recorded) == {"classification", "llm", "markdown"}
    assert rec.record_golden() == recorded
