import os
import re
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib.intake_status import TRANSITIONS

TS = os.path.join(os.path.dirname(__file__), "..", "src", "lib", "intake", "status.ts")


def _parse_ts(src: str) -> dict[str, frozenset[str]]:
    body = re.search(r"TRANSITIONS[^=]*=\s*\{(.*?)\n\}", src, re.S).group(1)
    out = {}
    for m in re.finditer(r"(\w+)\s*:\s*\[([^\]]*)\]", body):
        out[m.group(1)] = frozenset(re.findall(r"['\"](\w+)['\"]", m.group(2)))
    return out


def test_transitions_match_ts():
    if not os.path.exists(TS):
        pytest.skip("src/lib/intake/status.ts not created yet (Task 2)")
    assert _parse_ts(open(TS).read()) == TRANSITIONS
