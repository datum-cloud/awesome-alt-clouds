#!/usr/bin/env python3
"""
Duplicate detection for awesome-alt-clouds submissions.

Library used by the DB-keyed evaluation job (`evaluate_submission.py`). It has no GitHub side
effects: it only returns what matched.

  1. the clouds table in Turso (fail-open: when the database is unset or unreachable the
     check sees no existing clouds and warns). Matches on exact domain, fuzzy name
     (including exact-name equality for short brand names), or a live HTTP redirect proving
     the submitted URL and an existing entry resolve to the same domain (e.g. 'ory.sh' ->
     'ory.com'). The live fetch goes through the SSRF-safe `lib.fetcher.safe_get`.
  2. the watchlist table in Turso (same fail-open rule), to flag re-submissions of watched
     candidates without blocking them.

Closed/rejected submissions are intentionally NOT checked: a declined submission must be able
to re-submit freely, which is the whole point of the watchlist.
"""

import logging
import os
import re
import sys
from urllib.parse import urlparse

sys.path.insert(0, os.path.dirname(__file__))

from lib.clouds_repo import list_clouds  # noqa: E402
from lib.db import connect  # noqa: E402
from lib.fetcher import safe_get  # noqa: E402
from lib.watchlist_repo import list_watchlist  # noqa: E402

# Noise words stripped during name normalisation.
# 'io' is included to collapse TLD-style suffixes (e.g. "Fly.io" -> "fly").
_NAME_NOISE = {'cloud', 'ai', 'labs', 'inc', 'io', 'the'}


def normalize_domain(url: str) -> str:
    """Normalise a URL to bare domain (no www, no path, no query).

    Examples:
        'https://www.stripe.com/billing?ref=x' -> 'stripe.com'
        'http://fly.io/docs/'                  -> 'fly.io'
    """
    url = url.strip().lower()
    # Prepend scheme if missing so urlparse works
    if not url.startswith(('http://', 'https://')):
        url = 'https://' + url
    try:
        parsed = urlparse(url)
        domain = parsed.netloc or parsed.path
        # strip port if present
        domain = domain.split(':')[0]
        if domain.startswith('www.'):
            domain = domain[4:]
        # Reject anything that looks like plain text (contains spaces or lacks a dot)
        if ' ' in domain or '.' not in domain:
            return ''
        return domain
    except (ValueError, AttributeError):
        return ''


def normalize_name(name: str) -> str:
    """Normalise a service name for fuzzy matching.

    Lowercases, strips punctuation, removes noise words.
    Returns space-separated tokens to preserve word boundaries.

    Examples:
        'ZeroTier Labs' -> 'zerotier'
        'Namecheap' -> 'namecheap'
        'Heap' -> 'heap'
    """
    name = name.lower()
    name = re.sub(r'[^a-z0-9\s]', ' ', name)
    parts = [w for w in name.split() if w not in _NAME_NOISE]
    return ' '.join(parts)


def submission_name(issue_title: str, domain: str) -> str:
    """Derive a matchable service name from an issue title.

    Titles look like '[Submission] https://www.example.com/compute'. Matching
    on that raw string tokenises URL parts ('compute', 'https', ...) and flags
    unrelated services. Strip the prefix and any URLs; if nothing is left,
    fall back to the domain's first label (e.g. 'fuseenergy').
    """
    title = re.sub(r'^\s*\[submission\]\s*', '', issue_title, flags=re.IGNORECASE)
    title = re.sub(r'https?://\S+', ' ', title).strip()
    if title:
        return title
    return domain.split('.')[0] if domain else ''


def check_clouds_json(
    submitted_domain: str,
    submitted_name: str,
    clouds: list[dict],
) -> tuple[str | None, dict | None]:
    """Check submitted domain/name against the existing cloud entries.

    Returns:
        ('exact_domain', entry) — submitted domain matches an existing entry
        ('fuzzy_name', entry)   — submitted name fuzzy-matches an existing entry
        (None, None)            — no match
    """
    norm_submitted_name = normalize_name(submitted_name)

    fuzzy_match = None  # save first fuzzy hit, return only if no exact hit

    for entry in clouds:
        entry_domain = normalize_domain(entry.get('url', ''))
        if entry_domain and entry_domain == submitted_domain:
            return ('exact_domain', entry)

        # Fuzzy name check: token-set intersection (not character substring).
        # Character substring matching caused false positives like flagging
        # "Namecheap" as a duplicate of "Heap" because 'heap' ⊆ 'namecheap'.
        if fuzzy_match is None and norm_submitted_name:
            norm_entry_name = normalize_name(entry.get('name', ''))
            if not norm_entry_name:
                continue
            # Exact match after normalisation, regardless of length. Without
            # this, short brand names (e.g. "Ory" -> 'ory', 3 chars) never
            # reach the token-overlap check below and go undetected even
            # when submitted under the identical name.
            if norm_submitted_name == norm_entry_name:
                fuzzy_match = entry
                continue
            if len(norm_submitted_name) >= 4 and len(norm_entry_name) >= 4:
                submitted_tokens = {t for t in norm_submitted_name.split() if len(t) >= 4}
                entry_tokens = {t for t in norm_entry_name.split() if len(t) >= 4}
                if submitted_tokens and entry_tokens and submitted_tokens & entry_tokens:
                    fuzzy_match = entry

    if fuzzy_match is not None:
        return ('fuzzy_name', fuzzy_match)

    return (None, None)


def resolve_final_domain(url: str, timeout: int = 10) -> str:
    """Follow redirects for `url` and return the normalised domain it lands on.

    Used to catch cases where two different domains are actually the same
    site (e.g. 'ory.sh' 301-redirects to 'ory.com'). This is a live HTTP
    check, not a heuristic — a matched result is verified, not guessed.

    Returns '' on any failure (timeout, connection error, invalid URL, etc.)
    so callers can fail open and fall back to non-redirect-based matching.
    """
    try:
        headers = {'User-Agent': 'Mozilla/5.0 (compatible; AwesomeAltCloudsBot/1.0)'}
        resp = safe_get(url, headers=headers, timeout=timeout, stream=True)
        resp.close()
        return normalize_domain(resp.url)
    except Exception as e:
        logging.warning('Failed to resolve redirects for %s: %s', url, e)
        return ''


def check_clouds_json_with_redirects(
    submitted_domain: str,
    submitted_name: str,
    submitted_url: str,
    clouds: list[dict],
) -> tuple[str | None, dict | None]:
    """Wrap check_clouds_json with a targeted, live redirect check.

    Never scans all entries over the network — at most two live requests:
    one for the submitted URL, and (only if a fuzzy name candidate was
    found) one for that candidate's stored URL.

    Adds a third match type:
        ('redirect_domain', entry) — an HTTP redirect proves the submitted
        URL and an existing entry resolve to the same domain.
    """
    match_type, match = check_clouds_json(submitted_domain, submitted_name, clouds)

    if match_type == 'exact_domain':
        return (match_type, match)

    submitted_final = resolve_final_domain(submitted_url)

    if match_type == 'fuzzy_name':
        candidate_final = resolve_final_domain(match.get('url', ''))
        if submitted_final and candidate_final and submitted_final == candidate_final:
            return ('redirect_domain', match)
        return (match_type, match)

    # No name/domain match at all — check whether the submitted URL silently
    # redirects to an already-listed domain (e.g. a rebrand with a new name
    # but a forwarding old domain).
    if submitted_final and submitted_final != submitted_domain:
        redirect_match = next(
            (entry for entry in clouds if normalize_domain(entry.get('url', '')) == submitted_final),
            None,
        )
        if redirect_match:
            return ('redirect_domain', redirect_match)

    return (None, None)


def load_clouds() -> list[dict]:
    """Existing clouds as dicts (name/url/description/score/categories/tags).

    Fail-open: when TURSO_DATABASE_URL is unset, or the database cannot be read,
    log a warning and return an empty list (a submission is never blocked).
    """
    if not os.environ.get('TURSO_DATABASE_URL'):
        logging.warning('TURSO_DATABASE_URL is not set; skipping the existing-clouds check')
        return []
    try:
        return [
            {
                'name': c.name,
                'url': c.url,
                'description': c.description,
                'score': c.score,
                'categories': [c.category],
                'tags': list(c.tags),
            }
            for c in list_clouds(connect(), include_hidden=True)
        ]
    except Exception as e:  # DbError or anything unexpected: never block a submission
        logging.warning('Could not read clouds from the database; skipping that check: %s', e)
        return []


def load_watchlist() -> list[dict]:
    """Watchlist rows as dicts (name/url/category/criteriaNeed/reasonNotQualifying/...).

    Fail-open like load_clouds(): unset or unreachable database -> empty list + warning.
    """
    if not os.environ.get('TURSO_DATABASE_URL'):
        logging.warning('TURSO_DATABASE_URL is not set; skipping the watchlist check')
        return []
    try:
        return [
            {
                'name': r.name,
                'url': r.url,
                'category': r.category,
                'dateAdded': r.date_added,
                'reasonNotQualifying': r.reason_not_qualifying,
                'criteriaNeed': r.criteria_need,
                'lastReviewed': r.last_reviewed,
            }
            for r in list_watchlist(connect())
        ]
    except Exception as e:
        logging.warning('Could not read the watchlist from the database; skipping that check: %s', e)
        return []


def find_duplicate(url: str, name: str = '', clouds: list[dict] | None = None):
    """Return `(match_type, entry)` for an already-listed service, or `(None, None)`.

    `match_type` is 'exact_domain', 'redirect_domain' or 'fuzzy_name' (see
    `check_clouds_json_with_redirects`). `clouds` defaults to `load_clouds()`.
    """
    if clouds is None:
        clouds = load_clouds()
    return check_clouds_json_with_redirects(normalize_domain(url), name, url, clouds)


def find_watchlist_match(url: str, watchlist: list[dict] | None = None) -> dict | None:
    """The watchlist row whose domain equals `url`'s domain, or None. Never blocks a submission."""
    if watchlist is None:
        watchlist = load_watchlist()
    domain = normalize_domain(url)
    if not domain:
        return None
    return next((e for e in watchlist if normalize_domain(e.get('url', '')) == domain), None)
