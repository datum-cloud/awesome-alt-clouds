"""README-safe text rules. tests/fixtures/intake/readme_text.json is also asserted from
src/lib/readme-text.test.ts, so the Python and TypeScript validators cannot drift."""

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib.readme_text import clean_text, clean_url

FIXTURE = json.load(
    open(os.path.join(os.path.dirname(__file__), "fixtures", "intake", "readme_text.json"))
)


@pytest.mark.parametrize("field", ["name", "description"])
def test_text_fixture(field):
    for ok in FIXTURE[field]["accepted"]:
        assert clean_text(field, ok) == ok.strip()
    for bad in FIXTURE[field]["rejected"]:
        with pytest.raises(ValueError):
            clean_text(field, bad)


def test_url_fixture():
    for ok in FIXTURE["url"]["accepted"]:
        assert clean_url(ok) == ok
    for bad in FIXTURE["url"]["rejected"]:
        with pytest.raises(ValueError):
            clean_url(bad)


def test_text_is_trimmed_and_must_be_a_string():
    assert clean_text("name", "  Acme  ") == "Acme"
    with pytest.raises(ValueError):
        clean_text("name", 5)
    with pytest.raises(ValueError):
        clean_text("name", None)


def test_free_text_rules():
    from lib.readme_text import clean_free_text

    assert clean_free_text("reason", None) is None
    assert clean_free_text("reason", "  \n ") is None
    assert clean_free_text("reason", " ok [x] <b>\nline2\ttab ") == "ok [x] <b>\nline2\ttab"
    assert clean_free_text("reason", "x" * 1000) == "x" * 1000
    for bad in [
        "x" * 1001,
        "a\x00b",
        "a\x1bb",
        "a b",
        "a\x85b",
        "a\u202eb",
        "a\u2066b",
        "a\u2069b",
        5,
    ]:
        with pytest.raises(ValueError):
            clean_free_text("reason", bad)
