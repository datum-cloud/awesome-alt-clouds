#!/usr/bin/env python3
"""
Batch driver for profile generation.

Reads the clouds from the database, skips clouds that already have a profile,
calls generate_cloud_profile.py (which stores a draft profile in the database)
for up to BATCH_SIZE clouds, then writes a summary report at backfill_summary.json.

Env vars:
  BATCH_SIZE          — max clouds to process (default: 20)
  CATEGORY_FILTER     — only process clouds in this category (optional, exact match)
  SCORE_FILTER        — only process clouds with this score: "2", "3", or "all" (default: "all")
  TURSO_DATABASE_URL / TURSO_AUTH_TOKEN — the database to read clouds from and write profiles to
  LLM_PROVIDER        — passed through to generate_cloud_profile ("claude" default, or "qwen")
  ANTHROPIC_API_KEY   — passed through to generate_cloud_profile (claude provider)
  QWEN_BASE_URL       — passed through to generate_cloud_profile (qwen provider)
  DRY_RUN             — if "true", print slugs that would be processed; no API calls
"""

import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(__file__))
from lib.clouds_repo import list_clouds
from lib.db import Db, connect
from lib.slugify import slugify


def load_clouds(db: Db) -> list[dict]:
    """All clouds as dicts (slug/name/url/description/score/categories)."""
    return [
        {
            # The stored slug, not slugify(name): it survives a rename in the admin console.
            "slug": c.slug or slugify(c.name),
            "name": c.name,
            "url": c.url,
            "description": c.description,
            "score": c.score,
            "categories": [c.category],
        }
        for c in list_clouds(db)
    ]


def get_existing_slugs(db: Db) -> set[str]:
    """Slugs of clouds that already have a profile row."""
    rows = db.execute("SELECT c.slug AS slug FROM profiles p JOIN clouds c ON c.id = p.cloud_id")
    return {r["slug"] for r in rows}


def select_candidates(
    clouds: list[dict],
    existing_slugs: set[str],
    category_filter: str | None,
    score_filter: str,
    batch_size: int,
) -> list[dict]:
    """Filter clouds by score/category, skip ones with an existing profile, cap at batch_size."""
    candidates = []
    for cloud in clouds:
        slug = cloud.get("slug") or slugify(cloud["name"])
        if slug in existing_slugs:
            continue
        if score_filter != "all" and str(cloud.get("score", 0)) != score_filter:
            continue
        if category_filter:
            if not any(category_filter == cat for cat in cloud.get("categories", [])):
                continue
        candidates.append(cloud)
        if len(candidates) >= batch_size:
            break
    return candidates


def _run_generator(cloud: dict) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env.update(
        {
            "CLOUD_NAME": cloud["name"],
            "CLOUD_URL": cloud["url"],
            "CLOUD_SCORE": str(cloud.get("score", 3)),
            "CLOUD_CATEGORIES": ",".join(cloud.get("categories", [])),
            "CLOUD_DESCRIPTION": cloud.get("description", ""),
            "DRY_RUN": "false",
        }
    )
    return subprocess.run(
        [sys.executable, os.path.join(os.path.dirname(__file__), "generate_cloud_profile.py")],
        env=env,
        capture_output=True,
        text=True,
    )


def main():
    batch_size = int(os.environ.get("BATCH_SIZE", "20"))
    category_filter = os.environ.get("CATEGORY_FILTER", "").strip() or None
    score_filter = os.environ.get("SCORE_FILTER", "all") or "all"
    dry_run = os.environ.get("DRY_RUN", "false").lower() == "true"

    db = connect()
    clouds = load_clouds(db)
    existing_slugs = get_existing_slugs(db)
    candidates = select_candidates(
        clouds, existing_slugs, category_filter, score_filter, batch_size
    )

    print(f"Total clouds:        {len(clouds)}")
    print(f"Already have profile: {len(existing_slugs)}")
    print(f"Candidates batch:    {len(candidates)} (cap {batch_size})")
    if category_filter:
        print(f"Category filter:     {category_filter}")
    print(f"Score filter:        {score_filter}")

    if dry_run:
        for c in candidates:
            print(f"  Would generate: {c.get('slug') or slugify(c['name'])} ({c['name']})")
        return

    reports: list[dict] = []
    failed: list[dict] = []

    for cloud in candidates:
        slug = cloud.get("slug") or slugify(cloud["name"])
        print(f"\n--- Generating: {cloud['name']} ({slug}) ---")

        report_path = "profile_generation_report.json"
        if os.path.exists(report_path):
            os.remove(report_path)  # never pick up a previous cloud's report
        result = _run_generator(cloud)
        print(result.stdout)

        if result.returncode != 0:
            print(f"FAILED: {result.stderr}")
            failed.append(
                {
                    "name": cloud["name"],
                    "slug": slug,
                    "error": result.stderr[-500:],
                }
            )
            continue

        if os.path.exists(report_path):
            with open(report_path) as f:
                reports.append(json.load(f))

    summary = {
        "total_attempted": len(candidates),
        "succeeded": len(reports),
        "failed": len(failed),
        "failed_details": failed,
        "reports": reports,
    }
    with open("backfill_summary.json", "w") as f:
        json.dump(summary, f, indent=2)

    print(f"\nBatch complete: {len(reports)} generated, {len(failed)} failed")
    if failed:
        print("Failed clouds:")
        for item in failed:
            print(f"  - {item['name']}: {item['error'][:100]}")
        if not reports:
            # Nothing at all was generated: a broken setup (missing dependency, bad key), not a
            # few flaky sites. Fail the run so it does not show green.
            sys.exit(1)


if __name__ == "__main__":
    main()
