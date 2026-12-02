import os
import sys

import pytest
from bs4 import BeautifulSoup

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import evaluate_submission as es  # noqa: E402

PIXEL = (
    "https://t.co/i/adsct?bci=3&dv=America%2FChicago&tw_document_href=https%3A%2F%2Faethir.com%2F"
    "&tw_iframe_status=0&txn_id=oloau&type=javascript"
)


def soup(body):
    return BeautifulSoup(f"<html><body>{body}</body></html>", "html.parser")


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def unreachable(url, timeout=5, **kwargs):
        raise OSError("unreachable")

    monkeypatch.setattr(es, "safe_head", unreachable)


def test_a_pattern_only_in_the_query_string_is_not_a_match():
    # Aethir: a Twitter tracking pixel was reported as "Status page found".
    assert (
        es.find_link_matching(soup(f'<a href="{PIXEL}"></a>'), "https://aethir.com/", ["status"])
        is None
    )


@pytest.mark.parametrize(
    "link",
    [
        '<a href="https://status.acme.example/">x</a>',
        '<a href="/status">x</a>',
        '<a href="/about">System Status</a>',
    ],
)
def test_host_path_and_link_text_still_match(link):
    assert es.find_link_matching(soup(link), "https://acme.example/", ["status"])


def test_a_tracking_pixel_does_not_pass_production_indicators():
    r = es.check_production_indicators(soup(f'<a href="{PIXEL}"></a>'), "https://aethir.com/")
    assert r["passed"] is False


@pytest.mark.parametrize(
    "text", ["We translate your docs.", "Islands of compute.", "Talk to us on Slack."]
)
def test_sla_inside_another_word_is_not_an_sla(text):
    assert es.check_production_indicators(soup(text), "https://acme.example/")["passed"] is False


@pytest.mark.parametrize("text", ["A 99.9% uptime SLA.", "Our SLA: 99.95%.", "Service level terms"])
def test_a_real_sla_mention_still_passes(text):
    r = es.check_production_indicators(soup(text), "https://acme.example/")
    assert r == {
        "name": "Production Indicators",
        "passed": True,
        "evidence": "SLA mentioned on website",
    }
