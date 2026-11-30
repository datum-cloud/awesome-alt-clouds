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
