#!/usr/bin/env python3
"""
Shadow parity run: the Python evaluator and the TypeScript port on the same URLs, side by side.

Usage:
  python3 scripts/parity_shadow.py --source copy.db --urls urls.txt --out report.md

`--source` must be a LOCAL SQLite file (e.g. a dump of a preview database:
`turso db shell alt-clouds-pv-<x> .dump | sqlite3 copy.db`). Any remote URL is refused, so
this can never touch production or a live preview. The file is copied to a scratch file and
both evaluators write to that copy only. Each URL is queued twice (one row per evaluator);
the Python side runs `evaluate_row` in this process, the TS side runs
`bun scripts/ts-evaluate.ts <id>` (the server's `evaluateSubmissionRow`). Needs
ANTHROPIC_API_KEY and network access, exactly like the real evaluation.

Severity per URL: BLOCKER (different status, or different include/exclude outcome: score
>= 2), major (score, category or criteria differ), minor (tags only), ok.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import UTC, datetime

sys.path.insert(0, os.path.dirname(__file__))

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


def local_source(url: str) -> str:
    """The local file path behind `url`; exits for anything remote."""
    if url.startswith("file:"):
        path = url[len("file:") :]
    elif "://" in url:
        sys.exit(f"refusing {url!r}: only a local SQLite copy is allowed")
    else:
        path = url
    if not os.path.isfile(path):
        sys.exit(f"no such file: {path}")
    return path


def _included(row: dict) -> bool:
    return row.get("status") == "evaluated" and (row.get("score") or 0) >= 2


def compare(py: dict, ts: dict) -> tuple[str, list[str]]:
    diffs: list[str] = []
    for key in ("status", "score", "category", "criteria", "tags"):
        if py.get(key) != ts.get(key):
            diffs.append(f"{key}: {py.get(key)} vs {ts.get(key)}")
    if not diffs:
        return "ok", []
    if py.get("status") != ts.get("status") or _included(py) != _included(ts):
        return "BLOCKER", diffs
    if any(not d.startswith("tags:") for d in diffs):
        return "major", diffs
    return "minor", diffs


def _cell(row: dict) -> str:
    crit = row.get("criteria") or {}
    marks = "".join("✓" if crit.get(k) else "✗" for k in ("pricing", "self_service", "sla"))
    tags = ", ".join(row.get("tags") or [])
    return f"{row.get('status')} {row.get('score')}/3 {marks} {row.get('category') or '-'} [{tags}]"


def render_report(results: list[tuple[str, dict, dict, str, list[str]]]) -> str:
    counts = {s: sum(1 for r in results if r[3] == s) for s in ("BLOCKER", "major", "minor", "ok")}
    lines = [
        "# In-server intake parity report",
        "",
        f"Generated {datetime.now(UTC).strftime('%Y-%m-%d %H:%M UTC')} on a local copy.",
        f"{counts['BLOCKER']} blocker, {counts['major']} major, {counts['minor']} minor,"
        f" {counts['ok']} identical, of {len(results)} URLs.",
        "",
        "| URL | Python | TypeScript | Verdict | Differences |",
        "| --- | --- | --- | --- | --- |",
    ]
    for url, py, ts, severity, diffs in results:
        verdict = f"**{severity}**" if severity == "BLOCKER" else severity
        lines.append(
            f"| {url} | {_cell(py)} | {_cell(ts)} | {verdict} | {'; '.join(diffs) or '-'} |"
        )
    return "\n".join(lines) + "\n"


def _read_row(db, sid: int) -> dict:
    r = db.execute(
        "SELECT status, score, criteria, category, tags FROM submissions WHERE id = ?", (sid,)
    )[0]
    return {
        "status": r["status"],
        "score": r["score"],
        "criteria": json.loads(r["criteria"] or "{}"),
        "category": r["category"],
        "tags": json.loads(r["tags"] or "[]"),
    }


def _queue(db, url: str) -> int:
    now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    db.execute(
        "INSERT INTO submissions (url, status, status_changed_at, evaluated_at)"
        " VALUES (?, 'queued', ?, ?)",
        (url, now, now),
    )
    return db.execute("SELECT max(id) AS id FROM submissions")[0]["id"]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    parser.add_argument("--source", required=True, help="local SQLite copy (file:... or a path)")
    parser.add_argument("--urls", required=True, help="file with one URL per line")
    parser.add_argument("--out", required=True, help="markdown report to write")
    args = parser.parse_args(argv)
    if not os.environ.get("ANTHROPIC_API_KEY"):
        sys.exit("ANTHROPIC_API_KEY is required (both evaluators call Claude)")

    src = local_source(args.source)
    scratch = os.path.join(tempfile.mkdtemp(prefix="parity-"), "copy.db")
    shutil.copyfile(src, scratch)
    os.environ["TURSO_DATABASE_URL"] = f"file:{scratch}"
    os.environ.pop("DATA_ENV", None)  # a local copy is only allowed with DATA_ENV unset/local
    os.environ["INTAKE_RUNNER"] = "actions"

    from check_duplicates import load_clouds  # noqa: E402  (reads the env set above)
    from evaluate_submission import evaluate_row  # noqa: E402
    from lib.db import connect  # noqa: E402

    db = connect()
    db.execute("DELETE FROM settings WHERE key = 'intake_runner'")
    clouds = load_clouds()
    with open(args.urls) as f:
        urls = [u.strip() for u in f if u.strip() and not u.startswith("#")]

    results = []
    for url in urls:
        py_id, ts_id = _queue(db, url), _queue(db, url)
        evaluate_row(db, py_id, clouds)
        proc = subprocess.run(
            ["bun", os.path.join(ROOT, "scripts", "ts-evaluate.ts"), str(ts_id)],
            cwd=ROOT,
            env=os.environ.copy(),
            capture_output=True,
            text=True,
            timeout=300,
        )
        if proc.returncode != 0:
            print(f"TS evaluator failed for {url}: {proc.stderr[-500:]}", file=sys.stderr)
        py, ts = _read_row(db, py_id), _read_row(db, ts_id)
        severity, diffs = compare(py, ts)
        print(f"{severity:8} {url}")
        results.append((url, py, ts, severity, diffs))

    with open(args.out, "w") as f:
        f.write(render_report(results))
    print(f"Report written to {args.out} (scratch copy: {scratch})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
