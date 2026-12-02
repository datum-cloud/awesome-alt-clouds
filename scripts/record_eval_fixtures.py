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


GOLDEN = ROOT / "golden"

CLASSIFICATION_INPUTS = [
    {"category": "Workload Clouds", "tags": ["llm-inference", "gpu", "region:ch"]},
    {"category": "Foo Clouds", "tags": ["llm-inference", "gpu"]},
    {"category": "Infrastructure Clouds", "tags": ["llm-inference", "open-source", "region:de"]},
    {"category": "Workload Clouds", "tags": ["vector", "vector", "made-up", 7, "region:EU", "region:eu"]},
    {
        "category": "Workload Clouds",
        "tags": ["web-frontend", "app-hosting", "serverless-functions", "edge-functions",
                 "wasm-unikernel", "gpu"],
    },
    {
        "category": "Sovereign Clouds",
        "tags": ["agent-native", "open-source", "owns-hardware", "gpu", "region:ch", "region:de",
                 "region:fr", "region:it", "region:es"],
    },
    {"category": "Service Clouds", "tags": "not-a-list"},
    {"tags": ["gpu"]},
    {"category": None},
]

METADATA_CASES = [
    {"name": "long-content-clean-json", "url": "https://acme.example/", "content": "Acme runs GPUs. " * 20,
     "answer": '{"name": "Acme", "description": "Provides GPU cloud.", "category": "Workload Clouds", "tags": ["batch-gpu"]}'},
    {"name": "short-content-fenced-bad-category", "url": "https://acme.example/", "content": "tiny",
     "answer": '```json\n{"name": "Acme", "description": "Offers things.", "category": "Nope", "tags": ["llm-inference", "gpu"]}\n```'},
    {"name": "long-description-truncated", "url": "https://acme.example/", "content": "Acme runs GPUs. " * 20,
     "answer": '{"name": "Acme", "description": "' + "d" * 230 + '", "category": "Service Clouds", "tags": []}'},
    {"name": "astral-characters-truncated-by-code-point", "url": "https://acme.example/", "content": None,
     "answer": '{"name": "Acme", "description": "' + "\U0001F600" * 205 + '", "category": "Service Clouds", "tags": []}'},
    {"name": "not-json", "url": "https://acme.example/", "content": "Acme runs GPUs. " * 20,
     "answer": "Sorry, I cannot do that."},
]

FALLBACK_CASES = [
    {"name": "full-json", "url": "https://www.acme.example/",
     "answer": json.dumps({
         "criteria": [
             {"name": "Transparent Public Pricing", "passed": True, "evidence": "https://acme.example/pricing"},
             {"name": "Usage-based Self-Service", "passed": True, "evidence": "https://acme.example/signup"},
             {"name": "Production Indicators", "passed": False, "evidence": "Not found"}],
         "name": "Acme", "description": "Provides GPU cloud.", "category": "Workload Clouds",
         "tags": ["batch-gpu"], "recommendation": "Pricing found."})},
    {"name": "fenced-nested-invalid-category", "url": "https://acme.example/",
     "answer": "```json\n" + json.dumps({
         "criteria": [{"name": "Transparent Public Pricing", "passed": False, "evidence": "Not found"}],
         "name": "Acme", "description": "Offers cloud.", "category": "Weird", "tags": ["llm-inference"]}) + "\n```"},
    {"name": "empty-answer", "url": "https://acme.example/", "answer": ""},
    {"name": "missing-name", "url": "https://acme.example/",
     "answer": json.dumps({"criteria": [], "description": "x", "category": "Service Clouds"})},
]

MARKDOWN_CASES = [
    ({"url": "https://acme.example/", "company_name": "Acme", "score": 3, "fetch_method": "jina",
      "criteria": [{"name": "Transparent Public Pricing", "passed": True, "evidence": "Pricing page found at https://acme.example/pricing"},
                   {"name": "Usage-based Self-Service", "passed": True, "evidence": "Self-service signup available"},
                   {"name": "Production Indicators", "passed": True, "evidence": "SLA mentioned on website"}]},
     {"name": "Acme", "description": "Provides GPU cloud.", "category": "Workload Clouds", "tags": ["batch-gpu", "gpu"]}),
    ({"url": "https://acme.example/", "company_name": "Acme", "score": 2, "fetch_method": "direct",
      "criteria": [{"name": "A", "passed": True, "evidence": "x"}, {"name": "B", "passed": True, "evidence": "y"},
                   {"name": "C", "passed": False, "evidence": "z"}]},
     {"name": "Acme", "description": "Offers things.", "category": "Service Clouds", "tags": []}),
    ({"url": "https://acme.example/", "company_name": "Acme", "score": 1, "fetch_method": "jina",
      "criteria": [{"name": "A", "passed": True, "evidence": "x"}, {"name": "B", "passed": False, "evidence": "y"}]},
     None),
    ({"url": "https://acme.example/", "company_name": "Acme", "score": 2, "fetch_failed": True,
      "needs_manual_review": True, "fetch_method": None,
      "criteria": [{"name": "A", "passed": None, "evidence": "Could not verify (site protected)"}]},
     None),
    ({"url": "https://acme.example/", "company_name": "Acme", "score": 2, "fetch_method": "claude",
      "recommendation": "Pricing and status page found, looks legit", "needs_manual_review": True,
      "criteria": [{"name": "A", "passed": True, "evidence": "https://acme.example/pricing"},
                   {"name": "B", "passed": True, "evidence": "Not found"}]},
     {"name": "Acme", "description": "Delivers things.", "category": "Service Clouds", "tags": []}),
    ({"url": "https://acme.example/", "company_name": "Acme", "score": 2, "fetch_method": "jina",
      "criteria": [{"name": "A", "passed": True, "evidence": "x"}]},
     None),
]


def _fake_anthropic(answer: str, calls: list):
    import types

    class Messages:
        def create(self, model, max_tokens, messages, **kwargs):
            calls.append({"model": model, "max_tokens": max_tokens, "prompt": messages[0]["content"]})
            return SimpleNamespace(content=[SimpleNamespace(text=answer)])

    module = types.ModuleType("anthropic")
    module.Anthropic = lambda api_key=None: SimpleNamespace(messages=Messages())
    sys.modules["anthropic"] = module


def _call(fn, *args, answer: str):
    calls: list = []
    _fake_anthropic(answer, calls)
    es.ANTHROPIC_API_KEY = "test-key"
    es.assert_public_url = lambda url: None
    return fn(*args), calls


def record_golden() -> dict[str, object]:
    from lib.classification import classification_prompt_block, normalize_classification

    classification = {"prompt_block": classification_prompt_block(), "cases": []}
    for raw in CLASSIFICATION_INPUTS:
        data = json.loads(json.dumps(raw))
        warnings = normalize_classification(data)
        classification["cases"].append({"input": raw, "output": data, "warnings": warnings})

    llm = {"metadata": [], "fallback": []}
    for c in METADATA_CASES:
        result, calls = _call(es.generate_metadata_with_claude, c["url"], c["content"], answer=c["answer"])
        llm["metadata"].append({**c, "calls": calls, "result": result})
    for c in FALLBACK_CASES:
        result, calls = _call(es.evaluate_with_claude, c["url"], answer=c["answer"])
        llm["fallback"].append({**c, "calls": calls, "result": result})

    markdown = [
        {"result": r, "ai_metadata": m, "markdown": es.generate_single_result_markdown(r, m)}
        for r, m in MARKDOWN_CASES
    ]
    return {"classification": classification, "llm": llm, "markdown": markdown}


def main() -> int:
    for path in sorted((ROOT / "inputs").glob("*.json")):
        out = record(json.loads(path.read_text()))
        (ROOT / path.name).write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
        print(f"recorded {path.stem}")
    GOLDEN.mkdir(exist_ok=True)
    for name, data in record_golden().items():
        (GOLDEN / f"{name}.json").write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        print(f"recorded golden/{name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
