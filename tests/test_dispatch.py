import os
import sys
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib import dispatch  # noqa: E402
from lib.db_target import Target  # noqa: E402

PROD = Target("production", "alt-clouds")
PV = Target("preview", "alt-clouds-pv-x")


def _resp(status):
    r = MagicMock()
    r.status_code = status
    return r


def test_dispatch_posts_with_target_and_strips_caller_target(monkeypatch):
    monkeypatch.setenv("GITHUB_DISPATCH_TOKEN", "tok-secret")
    with patch("requests.post", return_value=_resp(204)) as post:
        ok = dispatch.dispatch(
            "evaluate-submission", {"batch_id": 3, "target": "preview", "db": "alt-clouds"}, PROD
        )
    assert ok is True
    kw = post.call_args.kwargs
    assert post.call_args.args[0] == (
        "https://api.github.com/repos/datum-cloud/awesome-alt-clouds/dispatches"
    )
    assert kw["json"] == {
        "event_type": "evaluate-submission",
        "client_payload": {"batch_id": 3, "target": "production"},
    }
    assert kw["headers"]["Authorization"] == "Bearer tok-secret"
    assert kw["timeout"] <= 10


def test_dispatch_preview_adds_db(monkeypatch):
    monkeypatch.setenv("GITHUB_DISPATCH_TOKEN", "t")
    with patch("requests.post", return_value=_resp(204)) as post:
        dispatch.dispatch("approve-submission", {"id": 1, "db": "alt-clouds"}, PV)
    assert post.call_args.kwargs["json"]["client_payload"] == {
        "id": 1,
        "target": "preview",
        "db": "alt-clouds-pv-x",
    }


def test_preview_data_changed_is_never_sent(monkeypatch):
    monkeypatch.setenv("GITHUB_DISPATCH_TOKEN", "t")
    with patch("requests.post") as post:
        assert dispatch.dispatch("data-changed", {}, PV) is True
    post.assert_not_called()


def test_dispatch_never_raises_and_never_logs_token(monkeypatch, capsys, caplog):
    monkeypatch.setenv("GITHUB_DISPATCH_TOKEN", "tok-secret")
    with patch("requests.post", side_effect=RuntimeError("boom tok-secret")):
        assert dispatch.dispatch("x", {}, PROD) is False
    with patch("requests.post", return_value=_resp(403)):
        assert dispatch.dispatch("x", {}, PROD) is False
    out = capsys.readouterr()
    assert "tok-secret" not in out.out + out.err + caplog.text


def test_dispatch_without_token_returns_false(monkeypatch):
    monkeypatch.delenv("GITHUB_DISPATCH_TOKEN", raising=False)
    with patch("requests.post") as post:
        assert dispatch.dispatch("x", {}, PROD) is False
    post.assert_not_called()
