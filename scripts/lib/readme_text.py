"""README-safe text: the values written verbatim into README.md bullets.

`format_entry` / `render_readme.py` write name, description and url as is, so a value that
can close the link (`]`, `)`), open a comment (`<!--`) or span lines would change what the
bullet means (a link to another site, forged tags) or break ENTRY_RE. Mirrors
`src/lib/readme-text.ts`; tests/fixtures/intake/readme_text.json is asserted from both.

Strict rules apply to NEW writes (approve job, admin POST). Legacy README data is not
re-validated (it has e.g. `<50ms`), so `import_to_turso` keeps its behaviour.

Caps: names in the README top out at 25 characters and descriptions at 232 (the evaluator
asks the LLM for <= 200), so name <= 100 and description <= 300 leave headroom.
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

MAX_LENGTH = {"name": 100, "description": 300}
MAX_URL = 2048

_CONTROL = re.compile("[\x00-\x1f\x7f-\x9f  ]")
_FORBIDDEN = re.compile(r"[\[\]<>]")  # also covers `](`, `<!--` and `-->`
_URL_FORBIDDEN = re.compile(r"""[\s()\[\]<>"\\]""")
_BLOCKED_SUFFIXES = (".localhost", ".local", ".internal")


def clean_text(field: str, value: object) -> str:
    """Trimmed `value` for a README name/description, or ValueError naming the problem."""
    if not isinstance(value, str):
        raise ValueError(f"{field} must be text")
    if _CONTROL.search(value):
        raise ValueError(f"{field} must not contain control characters or line breaks")
    text = value.strip()
    if not text:
        raise ValueError(f"{field} must not be empty")
    if len(text) > MAX_LENGTH[field]:
        raise ValueError(f"{field} must be at most {MAX_LENGTH[field]} characters")
    if _FORBIDDEN.search(text):
        raise ValueError(f"{field} must not contain [ ] < >")
    return text


def clean_url(value: object) -> str:
    """`value` if it is a plain public http(s) URL safe to put inside `(...)`; else ValueError.
    Mirrors the TS `checkPublicUrl` rules without resolving DNS."""
    if not isinstance(value, str) or not value:
        raise ValueError("url must be text")
    if len(value) > MAX_URL:
        raise ValueError("url is too long")
    if _CONTROL.search(value) or _URL_FORBIDDEN.search(value):
        raise ValueError("url contains characters that are not allowed")
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError as exc:
        raise ValueError("url is not valid") from exc
    if parts.scheme not in ("http", "https"):
        raise ValueError("url must be http or https")
    if parts.username or parts.password:
        raise ValueError("url must not contain credentials")
    if port not in (None, 80, 443):
        raise ValueError("url must not use a custom port")
    host = (parts.hostname or "").rstrip(".").lower()
    labels = host.split(".")
    if not host or ":" in host or host == "localhost" or host.endswith(_BLOCKED_SUFFIXES):
        raise ValueError("url host is not public")
    if re.fullmatch(r"0x[0-9a-f]*|\d+", labels[-1], re.I) or len(labels) < 2 or not all(labels):
        raise ValueError("url host is not public")
    return value


# Free text a visitor writes for an admin to read (graduation reason/evidence note). It is
# never written to README.md, only stored and shown HTML-escaped, so brackets are fine; the
# rules are length and control characters. Mirrors `cleanFreeText` in src/lib/readme-text.ts.
FREE_TEXT_MAX = 1000
_FREE_CONTROL = re.compile(
    "[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]"
)


def clean_free_text(field: str, value: object, max_length: int = FREE_TEXT_MAX) -> str | None:
    """Trimmed free text, None when empty/absent; ValueError when not text, too long or it
    holds control characters (tab, LF and CR are allowed)."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"{field} must be text")
    if _FREE_CONTROL.search(value):
        raise ValueError(f"{field} must not contain control characters")
    text = value.strip()
    if not text:
        return None
    if len(text) > max_length:
        raise ValueError(f"{field} must be at most {max_length} characters")
    return text
