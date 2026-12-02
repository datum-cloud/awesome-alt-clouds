import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import parity_shadow as ps  # noqa: E402


def _row(**kw):
    base = {
        "status": "evaluated",
        "score": 3,
        "criteria": {"pricing": True, "self_service": True, "sla": True},
        "category": "Infrastructure Clouds",
        "tags": ["gpu"],
    }
    base.update(kw)
    return base


def test_identical_outputs_are_ok():
    assert ps.compare(_row(), _row()) == ("ok", [])


def test_a_different_include_exclude_outcome_is_a_blocker():
    severity, diffs = ps.compare(
        _row(), _row(score=1, criteria={"pricing": True, "self_service": False, "sla": False})
    )
    assert severity == "BLOCKER"
    assert any("score" in d for d in diffs)


def test_a_different_status_is_a_blocker():
    assert ps.compare(_row(), _row(status="duplicate"))[0] == "BLOCKER"


def test_a_tag_only_difference_is_minor():
    severity, diffs = ps.compare(_row(), _row(tags=["gpu", "region:de"]))
    assert severity == "minor"
    assert diffs == ["tags: ['gpu'] vs ['gpu', 'region:de']"]


def test_a_category_or_score_difference_that_keeps_inclusion_is_major():
    assert ps.compare(_row(), _row(category="Workload Clouds"))[0] == "major"
    two = _row(score=2, criteria={"pricing": True, "self_service": True, "sla": False})
    assert ps.compare(_row(), two)[0] == "major"


@pytest.mark.parametrize(
    "url",
    [
        "libsql://alt-cloud-datum.turso.io",
        "https://alt-clouds-pv-x-datum.turso.io",
        "http://localhost:8080",
    ],
)
def test_refuses_any_remote_database(url):
    with pytest.raises(SystemExit):
        ps.local_source(url)


def test_accepts_a_local_file(tmp_path):
    f = tmp_path / "copy.db"
    f.write_bytes(b"")
    assert ps.local_source(f"file:{f}") == str(f)
    assert ps.local_source(str(f)) == str(f)


def test_report_flags_each_row():
    md = ps.render_report(
        [
            ("https://a.example/", _row(), _row(), "ok", []),
            (
                "https://b.example/",
                _row(),
                _row(status="failed"),
                "BLOCKER",
                ["status: evaluated vs failed"],
            ),
        ]
    )
    assert "| https://b.example/ |" in md
    assert "**BLOCKER**" in md
    assert "1 blocker" in md
