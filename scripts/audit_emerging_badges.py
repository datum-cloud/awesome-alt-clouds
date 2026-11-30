#!/usr/bin/env python3
"""One-off maintenance: re-score every Emerging & Unverified entry and correct its
stored score to match.

Every entry in this state once showed a green (3/3) badge regardless of its actual
score, which contradicts both the badge legend and the section's own "doesn't yet
fully meet criteria" description. This re-runs the same 3-criteria evaluation the
submission pipeline uses and fixes each entry's score in the database (the README
badge follows when it is re-rendered). `unverified` is never touched: graduating is
a separate, maintainer-approved flow.

Meant to run via the `audit-emerging-badges` workflow_dispatch workflow,
since it needs live network + LLM credentials — not on every push.

Never removes entries, even ones scoring below the 2/3 publish bar (the database
only stores 2 or 3 anyway); that call needs a maintainer, so sub-2/3 entries are
flagged in the report instead of touched.

Fail-open: a database error is reported, never raised.

Writes:
  audit_report.md  - summary of corrections and entries flagged for review
  $GITHUB_OUTPUT   - `changed=true|false` and `changed_count=<n>` (when set)
"""

import dataclasses
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from evaluate_submission import evaluate_service  # noqa: E402
from lib.clouds_repo import list_clouds, update_cloud  # noqa: E402
from lib.db import Db, DbError, connect  # noqa: E402
from lib.readme_entries import badge_for  # noqa: E402

EMERGING_LABEL = "🔵 Emerging & Unverified"


def audit(db: Db):
    """Re-score every unverified cloud and store corrected scores.

    Returns (changed, flagged, total): `changed` are entries whose stored score
    was updated, `flagged` are entries that scored below 2/3 (left untouched).
    """
    entries = [c for c in list_clouds(db) if c.unverified]
    changed = []
    flagged = []

    for cloud in entries:
        print(f"Evaluating {cloud.name} ({cloud.url})...")
        score = evaluate_service(cloud.url)["score"]

        if score < 2:
            flagged.append({"name": cloud.name, "url": cloud.url, "score": score})
            continue
        if score == cloud.score:
            continue
        try:
            update_cloud(db, dataclasses.replace(cloud, score=score))
        except (DbError, ValueError) as exc:
            print(f"WARNING: could not update {cloud.name}: {exc}", file=sys.stderr)
            continue
        changed.append(
            {
                "name": cloud.name,
                "url": cloud.url,
                "score": score,
                "badge": badge_for(cloud.score, unverified=True),
                "new_badge": badge_for(score, unverified=True),
            }
        )

    return changed, flagged, len(entries)


def build_report(total, changed, flagged):
    report = [f"## {EMERGING_LABEL} badge audit\n", f"Re-evaluated {total} entries.\n"]

    if changed:
        report.append("### Badges corrected\n")
        report.append("| Name | Old | New | Score |\n|------|-----|-----|-------|\n")
        for c in changed:
            report.append(f"| {c['name']} | {c['badge']} | {c['new_badge']} | {c['score']}/3 |\n")
    else:
        report.append("No badge corrections needed.\n")

    if flagged:
        report.append(
            "\n### Needs manual review (scored below 2/3 — may not belong in the public list)\n"
        )
        report.append("| Name | URL | Score |\n|------|-----|-------|\n")
        for f in flagged:
            report.append(f"| {f['name']} | {f['url']} | {f['score']}/3 |\n")

    return "\n".join(report)


def _write_outputs(changed_count):
    path = os.environ.get("GITHUB_OUTPUT", "")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as f:
        f.write(f"changed={'true' if changed_count else 'false'}\n")
        f.write(f"changed_count={changed_count}\n")


def _write_report(text):
    with open("audit_report.md", "w") as f:
        f.write(text)


def main():
    try:
        db = connect()
        changed, flagged, total = audit(db)
    except DbError as exc:
        print(f"WARNING: could not read the database: {exc}", file=sys.stderr)
        _write_report(f"Could not read the clouds database, nothing was audited: {exc}\n")
        _write_outputs(0)
        return 0

    if total == 0:
        print(f"No {EMERGING_LABEL} entries found")
        _write_report(f"No **{EMERGING_LABEL}** entries found — nothing to audit.\n")
        _write_outputs(0)
        return 0

    _write_report(build_report(total, changed, flagged))
    _write_outputs(len(changed))
    print(f"Corrected {len(changed)} badge(s), flagged {len(flagged)} entrie(s) for review")
    return 0


if __name__ == "__main__":
    sys.exit(main())
