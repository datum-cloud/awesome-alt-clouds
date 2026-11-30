import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import split_submission as ss


def _capture(monkeypatch):
    calls = []
    monkeypatch.setattr(
        ss, "add_labels", lambda n, labels, repo: calls.append(("label", n, labels))
    )
    monkeypatch.setattr(
        ss, "post_comment", lambda n, body, repo: calls.append(("comment", n, body))
    )
    return calls


def test_passing_child_is_labelled_ready_to_approve(monkeypatch):
    calls = _capture(monkeypatch)

    ss.gate_child(41, 3, {"services": [{}]}, "o/r")

    assert ("label", 41, ["ready-to-approve"]) in calls
    [body] = [c[2] for c in calls if c[0] == "comment"]
    assert "Comment `/approve` to publish" in body


def test_failing_child_needs_review(monkeypatch):
    calls = _capture(monkeypatch)

    ss.gate_child(41, 1, None, "o/r")

    assert ("label", 41, ["needs-review"]) in calls
    assert "ready-to-approve" not in str(calls)


def test_split_never_calls_a_pr_script():
    assert not hasattr(ss, "create_pr")
    assert "create_submission_pr" not in open(ss.__file__).read()
