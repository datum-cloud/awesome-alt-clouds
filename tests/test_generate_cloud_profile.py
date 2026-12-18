import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import generate_cloud_profile as gcp

SERVICE = {
    "name": "Acme Cloud",
    "url": "https://acme.example/",
    "description": "Hosts things.",
    "category": "Infrastructure Clouds",
    "score": 3,
}

MDX = """---
status: reviewed
tagline: "Cloud for acme"
pricingModel: usage-based
regions:
  - "Frankfurt"
---

## What makes Acme different

Body.
"""


def _fake_generate(mdx):
    def generate(name, url, score, categories, description):
        assert (name, url, score, categories) == (
            "Acme Cloud",
            "https://acme.example/",
            3,
            ["Infrastructure Clouds"],
        )
        return {"mdx": mdx, "fetch_method": "requests", "slug": "acme-cloud", "truncated": False}

    return generate


def test_build_profile_returns_draft_row(monkeypatch):
    monkeypatch.setattr(gcp, "generate_profile", _fake_generate(MDX))
    row = gcp.build_profile(SERVICE)
    assert row.status == "draft"  # forced, whatever the LLM wrote
    assert row.tagline == "Cloud for acme"
    assert row.regions == ["Frankfurt"]
    assert row.pricing_model == "usage-based"
    assert row.body_md.startswith("## What makes Acme different")


def test_build_profile_drops_unknown_pricing_model(monkeypatch):
    mdx = MDX.replace("usage-based", "barter")
    monkeypatch.setattr(gcp, "generate_profile", _fake_generate(mdx))
    assert gcp.build_profile(SERVICE).pricing_model is None


@pytest.mark.parametrize("failure", [RuntimeError("llm down"), SystemExit(1)])
def test_build_profile_returns_none_on_failure(monkeypatch, failure):
    def boom(*args):
        raise failure

    monkeypatch.setattr(gcp, "generate_profile", boom)
    assert gcp.build_profile(SERVICE) is None


def test_build_profile_returns_none_on_unparseable_output(monkeypatch):
    monkeypatch.setattr(gcp, "generate_profile", _fake_generate("no frontmatter here"))
    assert gcp.build_profile(SERVICE) is None


def test_call_claude_reads_text_blocks_after_thinking(monkeypatch):
    """A response that starts with a thinking block (adaptive thinking) yields its text blocks."""
    from types import SimpleNamespace

    response = SimpleNamespace(
        stop_reason="end_turn",
        content=[
            SimpleNamespace(type="thinking", thinking="", signature="sig"),
            SimpleNamespace(type="text", text="---\ntagline: A\n---\n"),
            SimpleNamespace(type="text", text="Body.\n"),
        ],
    )

    class FakeClient:
        def __init__(self, **_kwargs):
            self.messages = SimpleNamespace(create=lambda **_kw: response)

    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    # A stand-in module: the SDK is imported inside the function and need not be installed.
    monkeypatch.setitem(sys.modules, "anthropic", SimpleNamespace(Anthropic=FakeClient))
    text, truncated = gcp._call_claude_for_profile("prompt")
    assert text == "---\ntagline: A\n---\nBody."
    assert truncated is False


def test_call_claude_without_text_blocks_returns_empty(monkeypatch):
    from types import SimpleNamespace

    response = SimpleNamespace(
        stop_reason="max_tokens",
        content=[SimpleNamespace(type="thinking", thinking="", signature="sig")],
    )

    class FakeClient:
        def __init__(self, **_kwargs):
            self.messages = SimpleNamespace(create=lambda **_kw: response)

    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    # A stand-in module: the SDK is imported inside the function and need not be installed.
    monkeypatch.setitem(sys.modules, "anthropic", SimpleNamespace(Anthropic=FakeClient))
    assert gcp._call_claude_for_profile("prompt") == ("", True)


def test_call_claude_disables_thinking(monkeypatch):
    """The profile is a fixed-format summary: the request turns thinking off (claude-sonnet-5)."""
    from types import SimpleNamespace

    sent = {}

    def create(**kwargs):
        sent.update(kwargs)
        return SimpleNamespace(
            stop_reason="end_turn", content=[SimpleNamespace(type="text", text="ok")]
        )

    class FakeClient:
        def __init__(self, **_kwargs):
            self.messages = SimpleNamespace(create=create)

    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    monkeypatch.setitem(sys.modules, "anthropic", SimpleNamespace(Anthropic=FakeClient))
    gcp._call_claude_for_profile("prompt")
    assert sent["model"] == gcp.CLAUDE_MODEL
    assert sent["thinking"] == {"type": "disabled"}
