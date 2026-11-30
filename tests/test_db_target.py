import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib.db_target import Target, emits_data_changed, resolve_target  # noqa: E402


def test_resolve_target_production_ignores_db():
    assert resolve_target({"target": "production"}) == Target("production", "alt-clouds")
    assert resolve_target({"target": "production", "db": "alt-clouds-pv-x"}) == Target(
        "production", "alt-clouds"
    )
    assert resolve_target({"target": "production", "db": "evil; rm"}).db_name == "alt-clouds"


def test_resolve_target_preview_valid():
    t = resolve_target({"target": "preview", "db": "alt-clouds-pv-feat-foo-1a2b3c"})
    assert t == Target("preview", "alt-clouds-pv-feat-foo-1a2b3c")


@pytest.mark.parametrize(
    "payload",
    [
        {"target": "preview", "db": "alt-clouds"},
        {"target": "preview"},
        {"target": "preview", "db": ""},
        {"target": "preview", "db": None},
        {"target": "preview", "db": 5},
        {"target": "preview", "db": "alt-clouds-pv-x; rm"},
        {"target": "preview", "db": "alt-clouds-pv-"},
        {"target": "preview", "db": "alt-clouds-pv-UPPER"},
        {"target": "preview", "db": "alt-clouds-pv-" + "a" * 41},
        {"target": "preview", "db": "alt-clouds-pv-x\n"},
        {"target": "preview", "db": "other-alt-clouds-pv-x"},
        {"target": "Production"},
        {"target": "staging"},
        {"target": ""},
        {"target": None},
        {},
    ],
)
def test_resolve_target_preview_never_prod(payload):
    with pytest.raises(ValueError):
        resolve_target(payload)


def test_resolve_target_rejects_non_dict():
    with pytest.raises(ValueError):
        resolve_target(None)  # type: ignore[arg-type]


def test_preview_run_skips_data_changed():
    assert emits_data_changed(Target("production", "alt-clouds")) is True
    assert emits_data_changed(Target("preview", "alt-clouds-pv-x")) is False


def test_cli_writes_outputs(tmp_path, monkeypatch, capsys):
    from lib import db_target

    out = tmp_path / "out"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    monkeypatch.setenv("TARGET", "preview")
    monkeypatch.setenv("DB", "alt-clouds-pv-abc")
    assert db_target.main() == 0
    assert out.read_text() == "env=preview\ndb=alt-clouds-pv-abc\n"
    monkeypatch.setenv("DB", "alt-clouds")
    assert db_target.main() == 1  # invalid -> non-zero, nothing written
    assert out.read_text() == "env=preview\ndb=alt-clouds-pv-abc\n"
