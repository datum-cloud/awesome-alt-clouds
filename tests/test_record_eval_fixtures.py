"""The golden fixtures the TypeScript heuristics are replayed against still equal what the
Python heuristics produce, so a change to the Python code cannot leave them stale."""

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import record_eval_fixtures as rec  # noqa: E402

CASES = sorted((rec.ROOT / "inputs").glob("*.json"))


def test_there_are_recorded_cases():
    assert len(CASES) >= 13


@pytest.mark.parametrize("path", CASES, ids=lambda p: Path(p).stem)
def test_fixture_matches_the_python_heuristics(path):
    recorded = json.loads((rec.ROOT / path.name).read_text())
    assert rec.record(json.loads(path.read_text())) == recorded
