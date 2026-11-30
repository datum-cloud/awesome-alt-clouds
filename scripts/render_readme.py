"""Regenerate the README's entry bullets from the database.

Usage: python scripts/render_readme.py [README.md]

Everything outside the entry bullets of each `## <Category>` section (intro,
section prose, Contributing, ...) is kept exactly as it is in the file.
Prints `changed` or `unchanged`. Exits non-zero on failure.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from lib.clouds_repo import list_clouds, to_entry  # noqa: E402
from lib.db import Db, DbError, connect  # noqa: E402
from lib.entry_format import format_entry, parse_entry  # noqa: E402
from lib.taxonomy import CATEGORIES  # noqa: E402

DEFAULT_PATH = os.path.join(os.path.dirname(__file__), "..", "README.md")


def _is_bullet(line: str) -> bool:
    return parse_entry(line) is not None


def _splice_section(section: list[str], bullets: list[str]) -> list[str]:
    """`section` is the heading line plus everything up to the next `## `."""
    first = next((i for i, line in enumerate(section) if _is_bullet(line)), None)
    if first is not None:
        rest = [line for line in section[first:] if not _is_bullet(line)]
        return section[:first] + bullets + rest
    if not bullets:
        return section
    last_text = max(i for i, line in enumerate(section) if line.strip())
    return section[: last_text + 1] + [""] + bullets + section[last_text + 1 :]


def render_readme(db: Db, template: str) -> str:
    by_category: dict[str, list[str]] = {c: [] for c in CATEGORIES}
    for row in list_clouds(db):
        by_category.setdefault(row.category, []).append(format_entry(to_entry(row)))

    lines = template.split("\n")
    starts = [i for i, line in enumerate(lines) if line.startswith("## ")]
    out = lines[: starts[0]] if starts else list(lines)
    for n, start in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(lines)
        section = lines[start:end]
        heading = section[0][3:].strip()
        if heading in by_category:
            section = _splice_section(section, by_category[heading])
        out.extend(section)
    return "\n".join(out)


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_PATH
    try:
        with open(path, encoding="utf-8", newline="") as f:
            original = f.read()
        rendered = render_readme(connect(), original)
    except (DbError, OSError) as exc:
        print(f"Render failed: {exc}", file=sys.stderr)
        return 1
    if rendered == original:
        print("unchanged")
        return 0
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(rendered)
    print("changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
