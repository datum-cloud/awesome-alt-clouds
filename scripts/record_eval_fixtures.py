#!/usr/bin/env python3
"""Record the Python heuristics' results as golden fixtures for the TypeScript port.

For every `tests/fixtures/eval/inputs/<case>.json` ({url, html, pages, heads}) run the Python
`check_pricing_page`, `check_self_service`, `check_production_indicators` and
`extract_company_name` with the network replaced by the case's `pages` (URL -> HTML) and `heads`
(URLs answering 200 to HEAD), and write `tests/fixtures/eval/<case>.json` with an `expected`
block. `src/lib/intake/evaluate/heuristics.test.ts` replays the same cases through the port.
Re-run this only when the Python heuristics change on purpose.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(__file__))

from bs4 import BeautifulSoup  # noqa: E402

import evaluate_submission as es  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "eval"


def record(case: dict) -> dict:
    pages = case.get("pages", {})
    heads = set(case.get("heads", []))

    def fake_fetch_page(url, timeout=15, retries=2):
        html = pages.get(url)
        return (BeautifulSoup(html, "html.parser"), url) if html is not None else (None, None)

    def fake_probe(url, timeout=10):
        html = pages.get(url)
        if html is not None and len(html) > 200:
            return BeautifulSoup(html, "html.parser"), url
        return None, None

    def fake_head(url, timeout=5, **kwargs):
        if url in heads:
            return SimpleNamespace(status_code=200)
        raise OSError("unreachable")

    es.fetch_page, es._probe_url, es.safe_head = fake_fetch_page, fake_probe, fake_head
    soup = BeautifulSoup(case["html"], "html.parser")
    base = case["url"]
    criteria = [
        es.check_pricing_page(soup, base),
        es.check_self_service(soup, base),
        es.check_production_indicators(soup, base),
    ]
    expected = {"criteria": criteria, "company_name": es.extract_company_name(base, soup)}
    return {**case, "expected": expected}


def main() -> int:
    for path in sorted((ROOT / "inputs").glob("*.json")):
        out = record(json.loads(path.read_text()))
        (ROOT / path.name).write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
        print(f"recorded {path.stem}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
