"""Clean LLM-written profile text before it is stored.

Profile fields (tagline, headquarters, regions, services, socials, updates) come from
an LLM reading the candidate's own website, so they are untrusted. Pages escape them
on output; this strips markup characters and control characters at write time as a
second layer. Mirrors src/lib/intake/approve/profile-text.ts (shared fixture
tests/fixtures/intake/profile_text.json).
"""

import re

_CONTROL = re.compile(r"[\u0000-\u001f\u007f-\u009f\u2028\u2029]")
_MARKUP = re.compile(r"[<>]")
_SPACES = re.compile(r" {2,}")


def clean_profile_text(value):
    """`value` as safe plain text, or None when nothing is left."""
    if value is None:
        return None
    text = _MARKUP.sub("", _CONTROL.sub(" ", str(value)))
    text = _SPACES.sub(" ", text).strip()
    return text or None


def clean_profile_list(values) -> list[str]:
    return [t for t in (clean_profile_text(v) for v in values or []) if t]
