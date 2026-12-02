#!/usr/bin/env python3
"""
Evaluate queued submissions against the 3 criteria, keyed by database id:
1. Transparent Public Pricing - Publicly visible pricing page
2. Usage-based Self-Service - Self-service signup with usage-based billing
3. Production Indicators - Public SLA or status page

    python scripts/evaluate_submission.py --batch <batch_id>
    python scripts/evaluate_submission.py --id <submission_id>

Per row: compare-and-set queued -> evaluating (a row that is not queued is skipped), then
duplicate check (-> duplicate) or evaluate_service() + generate_metadata() (-> evaluated, with
score/criteria/report/suggested). Any exception -> failed + last_error. Always exits 0
(fail-open: the sweep retries stuck rows); the status page shows the outcome.
"""

import argparse
import json
import os
import re
import sys
from datetime import UTC, datetime

import requests
from urllib.parse import urlparse, urljoin
from bs4 import BeautifulSoup

sys.path.insert(0, os.path.dirname(__file__))

from lib.classification import (  # noqa: E402
    classification_prompt_block,
    normalize_classification,
)
from check_duplicates import (  # noqa: E402
    check_clouds_json,
    find_duplicate,
    find_watchlist_match,
    load_clouds,
    normalize_domain,
)
from lib.db import connect  # noqa: E402
from lib.intake_mode import server_mode_active  # noqa: E402
from lib.intake_repo import get_batch_submissions, get_submission, transition  # noqa: E402
from lib.taxonomy import CATEGORIES as _TAXONOMY_CATEGORIES  # noqa: E402
from lib.fetcher import (  # noqa: E402  re-exported for backward compatibility
    fetch_page,
    fetch_page_with_fallback,
    _jina_markdown_to_soup,
    _soup_has_meaningful_content,
    _probe_url,
    UnsafeUrlError,
    assert_public_url,
    safe_head,
)

# Categories available in the awesome list (single source of truth: lib/taxonomy.py)
CATEGORIES = list(_TAXONOMY_CATEGORIES)


def find_link_matching(soup, base_url, patterns):
    """Find a link on the page matching any of the given patterns"""
    if not soup:
        return None

    for pattern in patterns:
        for a in soup.find_all('a', href=True):
            text = a.get_text().lower()
            if pattern in _link_target(base_url, a['href']) or pattern in text:
                return urljoin(base_url, a['href'])

    return None


def _link_target(base_url, href):
    """Host + path of an http(s) link, lowercased; '' for anything else. The query string and
    fragment are left out: tracking pixels carry words like `tw_iframe_status` there."""
    parsed = urlparse(urljoin(base_url, href))
    if parsed.scheme not in ('http', 'https'):
        return ''
    return (parsed.netloc + parsed.path).lower()


def _check_pricing_indicators(soup):
    """Return True if the page contains pricing indicators."""
    text = soup.get_text().lower()
    price_indicators = [
        '$', '€', '£', '/month', '/mo', '/year', '/yr', '/hr',
        'per hour', 'per month', 'per year', 'free tier', 'free plan',
        'pay as you go', 'pay-as-you-go', 'usage-based',
    ]
    return any(indicator in text for indicator in price_indicators)


def check_pricing_page(soup, base_url):
    """Check for transparent public pricing"""
    result = {
        'name': 'Transparent Public Pricing',
        'passed': False,
        'evidence': 'No pricing page found'
    }

    pricing_patterns = ['pricing', 'price', 'plans', 'cost', 'rates']
    pricing_url = find_link_matching(soup, base_url, pricing_patterns)

    if pricing_url:
        pricing_soup, final_url = fetch_page(pricing_url)
        if pricing_soup and _check_pricing_indicators(pricing_soup):
            result['passed'] = True
            result['evidence'] = f'Pricing page found at {final_url}'
            return result
        if pricing_soup:
            result['evidence'] = 'Pricing page exists but no clear pricing found'

    # Fallback: check if the homepage itself contains pricing indicators
    if soup and _check_pricing_indicators(soup):
        result['passed'] = True
        result['evidence'] = 'Pricing information found on homepage'
        return result

    # Fallback: probe common pricing URL patterns directly
    parsed = urlparse(base_url)
    base = f"{parsed.scheme}://{parsed.netloc}"
    for path in ['/pricing', '/plans', '/price', '/#pricing', '/#plans']:
        probe_url = base + path
        probe_soup, probe_final = _probe_url(probe_url)
        if probe_soup and _check_pricing_indicators(probe_soup):
            result['passed'] = True
            result['evidence'] = f'Pricing page found at {probe_final}'
            return result

    return result


def _has_signup_indicators(soup):
    """Return True if the page contains signup/self-service indicators."""
    signup_patterns = [
        'signup', 'sign-up', 'sign up', 'register', 'get started',
        'start free', 'try free', 'try for free', 'create account',
        'start building', 'get started free', 'free trial', 'start trial',
        'sign in', 'log in', 'login', 'signin',
    ]

    # Check links and buttons
    for a in soup.find_all(['a', 'button']):
        text = a.get_text().lower().strip()
        href = a.get('href', '').lower()
        for pattern in signup_patterns:
            if pattern in text or pattern in href:
                return True

    # Check forms
    for form in soup.find_all('form'):
        form_text = form.get_text().lower()
        if any(p in form_text for p in ['email', 'sign up', 'register', 'password']):
            return True

    # Check full page text as last resort (for Jina markdown-converted pages)
    text = soup.get_text().lower()
    strong_signals = ['sign up', 'create account', 'start free trial', 'get started free', 'try for free']
    return any(signal in text for signal in strong_signals)


def check_self_service(soup, base_url):
    """Check for usage-based self-service signup"""
    result = {
        'name': 'Usage-based Self-Service',
        'passed': False,
        'evidence': 'No self-service signup found'
    }

    if not soup:
        return result

    if _has_signup_indicators(soup):
        result['passed'] = True
        result['evidence'] = 'Self-service signup available'
        return result

    # Fallback: probe common signup URL patterns
    parsed = urlparse(base_url)
    base = f"{parsed.scheme}://{parsed.netloc}"
    for path in ['/signup', '/sign-up', '/register', '/login', '/signin']:
        probe_soup, probe_final = _probe_url(base + path)
        if probe_soup:
            # A 200 on a signup/login page is strong evidence
            result['passed'] = True
            result['evidence'] = f'Signup page found at {probe_final}'
            return result

    return result


def check_production_indicators(soup, base_url):
    """Check for production indicators (SLA, status page)"""
    result = {
        'name': 'Production Indicators',
        'passed': False,
        'evidence': 'No SLA or status page found'
    }

    # Check for status page link
    status_patterns = ['status', 'uptime', 'system status']
    status_url = find_link_matching(soup, base_url, status_patterns)

    if status_url:
        result['passed'] = True
        result['evidence'] = f'Status page found: {status_url}'
        return result

    # Check for SLA in page text
    if soup:
        text = soup.get_text().lower()
        # "sla" only as a word: "translate", "islands", "Slack" are not an SLA.
        sla_patterns = ['service level', '99.9%', '99.99%', 'uptime guarantee']

        if re.search(r'\bsla\b', text) or any(p in text for p in sla_patterns):
            result['passed'] = True
            result['evidence'] = 'SLA mentioned on website'
            return result

    # Try common status page URLs
    domain = urlparse(base_url).netloc.replace('www.', '')
    common_status_urls = [
        f'https://status.{domain}',
        f'https://{domain}/status',
        f'https://{domain.split(".")[0]}.statuspage.io',
    ]

    for status_url in common_status_urls:
        try:
            response = safe_head(status_url, timeout=5)
            if response.status_code == 200:
                result['passed'] = True
                result['evidence'] = f'Status page found: {status_url}'
                return result
        except:
            continue

    return result


def extract_company_name(url, soup):
    """Try to extract company name from the page"""
    if soup:
        # Try title tag
        title = soup.find('title')
        if title:
            name = title.get_text().split('|')[0].split('-')[0].strip()
            if name and len(name) < 50:
                return name

    # Fallback to domain
    domain = urlparse(url).netloc.replace('www.', '')
    return domain.split('.')[0].title()


ANTHROPIC_API_KEY = os.environ.get("ANTHROPIC_API_KEY")
CLAUDE_MODEL = "claude-haiku-4-5-20251001"

QWEN_MODEL = "qwen3.6-35b-a3b"

# Set LLM_PROVIDER=qwen to use the self-hosted Qwen endpoint instead of Claude.
# Defaults to claude. Whichever provider is selected, the corresponding secret
# (ANTHROPIC_API_KEY or QWEN_BASE_URL) must be present.
LLM_PROVIDER = os.environ.get("LLM_PROVIDER", "claude").lower()


def generate_metadata_with_claude(url, page_content=None):
    """Use Claude API to generate name, description, and category"""
    if not ANTHROPIC_API_KEY:
        print("ERROR: ANTHROPIC_API_KEY not set, cannot generate AI metadata")
        return None

    print(f"Calling Claude API for {url}...")

    try:
        import anthropic
        client = anthropic.Anthropic(api_key=ANTHROPIC_API_KEY)

        categories_list = classification_prompt_block()

        if page_content and len(page_content.strip()) > 100:
            truncated_content = page_content[:15000]
            prompt = f"""Analyze this cloud service website and provide metadata for an awesome list entry.

URL: {url}

Page content:
{truncated_content}

Based on the website content, provide:
1. **Name**: The official service/company name (short, no taglines)
2. **Description**: A concise description (max 200 characters) of what the service does, written in third person, starting with a verb like "Provides", "Offers", "Delivers", etc.
3. **Category**: The most appropriate category from this list:
{categories_list}

Respond in this exact JSON format only, no other text:
{{"name": "Service Name", "description": "Description here under 200 chars.", "category": "Category Name", "tags": ["tag-slug"]}}"""
        else:
            prompt = f"""I need metadata for a cloud service submission, but I couldn't fetch the website content (likely Cloudflare protected).

URL: {url}

Based on your knowledge of this service (from the URL/domain), provide:
1. **Name**: The official service/company name (short, no taglines)
2. **Description**: A concise description (max 200 characters) of what the service does, written in third person, starting with a verb like "Provides", "Offers", "Delivers", etc.
3. **Category**: The most appropriate category from this list:
{categories_list}

If you don't recognize this service, make a reasonable guess based on the domain name.

Respond in this exact JSON format only, no other text:
{{"name": "Service Name", "description": "Description here under 200 chars.", "category": "Category Name", "tags": ["tag-slug"]}}"""

        message = client.messages.create(
            model=CLAUDE_MODEL,
            max_tokens=1024,
            messages=[{"role": "user", "content": prompt}],
        )

        response_text = message.content[0].text.strip()

        # Handle case where response might have markdown code blocks
        if "```" in response_text:
            json_match = re.search(r'\{[^}]+\}', response_text)
            if json_match:
                response_text = json_match.group(0)

        metadata = json.loads(response_text)

        normalize_classification(metadata)

        if len(metadata.get('description', '')) > 200:
            metadata['description'] = metadata['description'][:197] + "..."

        print(f"Claude generated metadata: {metadata}")
        return metadata

    except Exception as e:
        print(f"Error calling Claude API: {e}")
        return None


def evaluate_with_claude(url):
    """Last-resort evaluation using Claude when both scrapers fail.

    Evaluates from training knowledge without web search.
    Returns a dict with criteria, score, name, description, category,
    recommendation, and fetch_method='claude', or None on failure.
    """
    if not ANTHROPIC_API_KEY:
        print("ERROR: ANTHROPIC_API_KEY not set, cannot use Claude fallback")
        return None

    print(f"Falling back to Claude for {url}...")

    try:
        import anthropic
        client = anthropic.Anthropic(api_key=ANTHROPIC_API_KEY)

        domain = urlparse(url).netloc.replace('www.', '')
        categories_list = classification_prompt_block()

        prompt = f"""Evaluate this cloud service for an awesome list based on your knowledge.

URL: {url}
Domain: {domain}

Based on what you know about this service, assess these 3 criteria and provide evidence URLs where possible:
1. Transparent Public Pricing - public pricing page with actual prices shown
2. Usage-based Self-Service - can sign up and use without contacting sales
3. Production Indicators - public SLA or status page exists

Also provide:
- name: official service name (short, no taglines)
- description: what the service does (max 200 chars, start with "Provides", "Offers", "Delivers", etc.)
- category: best fit from this list:
{categories_list}
- recommendation: one sentence (e.g. "Pricing and status page found — looks legit" or "No SLA evidence found — review carefully")

If you cannot confirm a criterion, set passed to false and evidence to "Not found".

Respond in this exact JSON format only, no other text:
{{
  "criteria": [
    {{"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"}},
    {{"name": "Usage-based Self-Service", "passed": true, "evidence": "https://example.com/signup"}},
    {{"name": "Production Indicators", "passed": false, "evidence": "Not found"}}
  ],
  "name": "Service Name",
  "description": "Description under 200 chars.",
  "category": "Category Name",
  "tags": ["tag-slug"],
  "recommendation": "One sentence recommendation"
}}"""

        message = client.messages.create(
            model=CLAUDE_MODEL,
            max_tokens=1024,
            messages=[{"role": "user", "content": prompt}],
        )

        response_text = message.content[0].text.strip()

        if not response_text:
            print(f"Claude returned no text for {url}")
            return None

        if "```" in response_text:
            json_match = re.search(r'\{[\s\S]+\}', response_text)
            if json_match:
                response_text = json_match.group(0)

        data = json.loads(response_text)

        score = sum(1 for c in data.get('criteria', []) if c.get('passed'))
        normalize_classification(data)
        if len(data.get('description', '')) > 200:
            data['description'] = data['description'][:197] + "..."

        print(f"Claude fallback result: score={score}/3, name={data['name']}")
        return {
            'criteria': data['criteria'],
            'score': score,
            'name': data['name'],
            'description': data['description'],
            'category': data['category'],
            'tags': data.get('tags', []),
            'recommendation': data.get('recommendation', ''),
            'fetch_method': 'claude',
        }

    except Exception as e:
        print(f"Error in Claude fallback for {url}: {e}")
        return None


def generate_metadata_with_qwen(url, page_content=None):
    """Use self-hosted Qwen API to generate name, description, and category."""
    base_url = os.environ.get('QWEN_BASE_URL')
    if not base_url:
        print("ERROR: QWEN_BASE_URL not set, cannot generate AI metadata")
        return None

    print(f"Calling Qwen API for {url}...")

    try:
        import openai
        client = openai.OpenAI(base_url=base_url, api_key="not-needed")

        categories_list = classification_prompt_block()

        if page_content and len(page_content.strip()) > 100:
            truncated_content = page_content[:15000]
            prompt = f"""Analyze this cloud service website and provide metadata for an awesome list entry.

URL: {url}

Page content:
{truncated_content}

Based on the website content, provide:
1. **Name**: The official service/company name (short, no taglines)
2. **Description**: A concise description (max 200 characters) of what the service does, written in third person, starting with a verb like "Provides", "Offers", "Delivers", etc.
3. **Category**: The most appropriate category from this list:
{categories_list}

Respond in this exact JSON format only, no other text:
{{"name": "Service Name", "description": "Description here under 200 chars.", "category": "Category Name", "tags": ["tag-slug"]}}"""
        else:
            prompt = f"""I need metadata for a cloud service submission, but I couldn't fetch the website content (likely Cloudflare protected).

URL: {url}

Based on your knowledge of this service (from the URL/domain), provide:
1. **Name**: The official service/company name (short, no taglines)
2. **Description**: A concise description (max 200 characters) of what the service does, written in third person, starting with a verb like "Provides", "Offers", "Delivers", etc.
3. **Category**: The most appropriate category from this list:
{categories_list}

If you don't recognize this service, make a reasonable guess based on the domain name.

Respond in this exact JSON format only, no other text:
{{"name": "Service Name", "description": "Description here under 200 chars.", "category": "Category Name", "tags": ["tag-slug"]}}"""

        message = client.chat.completions.create(
            model=QWEN_MODEL,
            max_tokens=1024,
            messages=[{"role": "user", "content": prompt}],
            extra_body={"chat_template_kwargs": {"enable_thinking": False}},
        )

        response_text = (message.choices[0].message.content or "").strip()
        response_text = re.sub(r'<think>[\s\S]*?</think>', '', response_text).strip()

        # Parse JSON from response
        # Handle case where response might have markdown code blocks
        if "```" in response_text:
            json_match = re.search(r'\{[^}]+\}', response_text)
            if json_match:
                response_text = json_match.group(0)

        metadata = json.loads(response_text)

        # Validate category
        normalize_classification(metadata)

        # Truncate description if too long
        if len(metadata.get('description', '')) > 200:
            metadata['description'] = metadata['description'][:197] + "..."

        print(f"Qwen generated metadata: {metadata}")
        return metadata

    except Exception as e:
        print(f"Error calling Qwen API: {e}")
        return None


def evaluate_with_qwen(url):
    """Last-resort evaluation using Qwen when both scrapers fail.

    Evaluates from training knowledge without web search.
    Returns a dict with criteria, score, name, description, category,
    recommendation, and fetch_method='qwen', or None on failure.
    """
    base_url = os.environ.get('QWEN_BASE_URL')
    if not base_url:
        print("ERROR: QWEN_BASE_URL not set, cannot use Qwen evaluation")
        return None

    print(f"Falling back to Qwen evaluation for {url}...")

    try:
        import openai
        client = openai.OpenAI(base_url=base_url, api_key="not-needed")

        domain = urlparse(url).netloc.replace('www.', '')
        categories_list = classification_prompt_block()

        prompt = f"""Evaluate this cloud service for an awesome list based on your knowledge.

URL: {url}
Domain: {domain}

Assess these 3 criteria and provide evidence from your knowledge:
1. Transparent Public Pricing - public pricing page with actual prices shown
2. Usage-based Self-Service - can sign up and use without contacting sales
3. Production Indicators - public SLA or status page exists

Also provide:
- name: official service name (short, no taglines)
- description: what the service does (max 200 chars, start with "Provides", "Offers", "Delivers", etc.)
- category: best fit from this list:
{categories_list}
- recommendation: one sentence (e.g. "Pricing and status page found — looks legit" or "No SLA evidence found — review carefully")

If you have no evidence for a criterion, set passed to false and evidence to "Not found".

Respond in this exact JSON format only, no other text:
{{
  "criteria": [
    {{"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"}},
    {{"name": "Usage-based Self-Service", "passed": true, "evidence": "https://example.com/signup"}},
    {{"name": "Production Indicators", "passed": false, "evidence": "Not found"}}
  ],
  "name": "Service Name",
  "description": "Description under 200 chars.",
  "category": "Category Name",
  "tags": ["tag-slug"],
  "recommendation": "One sentence recommendation"
}}"""

        message = client.chat.completions.create(
            model=QWEN_MODEL,
            max_tokens=1024,
            messages=[{"role": "user", "content": prompt}],
            extra_body={"chat_template_kwargs": {"enable_thinking": False}},
        )

        response_text = (message.choices[0].message.content or "").strip()
        response_text = re.sub(r'<think>[\s\S]*?</think>', '', response_text).strip()

        if not response_text:
            print(f"Qwen returned no text for {url}")
            return None

        # Strip markdown code fences if present
        if "```" in response_text:
            json_match = re.search(r'\{[\s\S]+\}', response_text)
            if json_match:
                response_text = json_match.group(0)

        data = json.loads(response_text)

        # Validate and normalise
        score = sum(1 for c in data.get('criteria', []) if c.get('passed'))
        normalize_classification(data)
        if len(data.get('description', '')) > 200:
            data['description'] = data['description'][:197] + "..."

        print(f"Qwen result: score={score}/3, name={data['name']}")
        return {
            'criteria': data['criteria'],
            'score': score,
            'name': data['name'],
            'description': data['description'],
            'category': data['category'],
            'tags': data.get('tags', []),
            'recommendation': data.get('recommendation', ''),
            'fetch_method': 'qwen',
        }

    except Exception as e:
        print(f"Error in Qwen evaluation for {url}: {e}")
        return None


def generate_metadata(url, page_content=None):
    """Dispatch metadata generation to the provider selected by LLM_PROVIDER."""
    try:
        assert_public_url(url)  # never hand a private URL to a third-party LLM tool
    except UnsafeUrlError as e:
        print(f"Refusing metadata generation for {url}: {e}")
        return None
    if LLM_PROVIDER == "qwen":
        return generate_metadata_with_qwen(url, page_content)
    return generate_metadata_with_claude(url, page_content)


def evaluate_with_llm(url):
    """Dispatch last-resort LLM evaluation to the provider selected by LLM_PROVIDER."""
    try:
        assert_public_url(url)  # web_search would fetch the URL from a third party
    except UnsafeUrlError as e:
        print(f"Refusing LLM evaluation for {url}: {e}")
        return None
    if LLM_PROVIDER == "qwen":
        return evaluate_with_qwen(url)
    return evaluate_with_claude(url)


def evaluate_service(url):
    """Evaluate a service against all 3 criteria using the fetch cascade."""
    print(f"Evaluating: {url}")
    assert_public_url(url)  # raises UnsafeUrlError BEFORE any stage (Jina, direct, web_search)

    soup, final_url, fetch_method = fetch_page_with_fallback(url)

    if fetch_method is None:
        # Both scrapers failed — try the LLM fallback as last resort
        ws_result = evaluate_with_llm(url)
        if ws_result:
            return {
                'url': url,
                'company_name': ws_result['name'],
                'score': ws_result['score'],
                'criteria': ws_result['criteria'],
                'fetch_failed': False,
                'fetch_method': ws_result['fetch_method'],
                'needs_manual_review': ws_result['score'] < 3,
                'ai_metadata': {
                    'name': ws_result['name'],
                    'description': ws_result['description'],
                    'category': ws_result['category'],
                    'tags': ws_result.get('tags', []),
                },
                'recommendation': ws_result['recommendation'],
                'page_content': '',
            }
        # All three stages failed — preserve existing behaviour
        return {
            'url': url,
            'company_name': extract_company_name(url, None),
            'score': 2,
            'criteria': [
                {'name': 'Transparent Public Pricing', 'passed': None, 'evidence': 'Could not verify (site protected)'},
                {'name': 'Usage-based Self-Service',    'passed': None, 'evidence': 'Could not verify (site protected)'},
                {'name': 'Production Indicators',       'passed': None, 'evidence': 'Could not verify (site protected)'},
            ],
            'fetch_failed': True,
            'fetch_method': None,
            'needs_manual_review': True,
            'page_content': '',
        }

    base_url = final_url or url
    criteria = [
        check_pricing_page(soup, base_url),
        check_self_service(soup, base_url),
        check_production_indicators(soup, base_url),
    ]
    score = sum(1 for c in criteria if c['passed'])

    return {
        'url': url,
        'company_name': extract_company_name(url, soup),
        'score': score,
        'criteria': criteria,
        'fetch_failed': False,
        'fetch_method': fetch_method,
        'page_content': soup.get_text()[:20000],
    }


def generate_single_result_markdown(result, ai_metadata=None):
    """Generate markdown for a single service result"""
    score = result['score']
    fetch_failed = result.get('fetch_failed', False)
    needs_manual = result.get('needs_manual_review', False)
    fetch_method = result.get('fetch_method')
    recommendation = result.get('recommendation', '')

    if fetch_failed:
        status = "Needs Manual Review"
        emoji = "orange_circle"
    elif score == 3:
        status = "Ready to Merge"
        emoji = "green_circle"
    elif score == 2:
        status = "Needs Review"
        emoji = "yellow_circle"
    else:
        status = "Does Not Meet Criteria"
        emoji = "red_circle"

    web_search_badge = " *(verified via LLM)*" if fetch_method in ("qwen", "claude") else ""

    md = f"""### {result['company_name']}

**URL:** {result['url']}
**Score:** {score}/3 :{emoji}: {status}{web_search_badge}
"""

    if fetch_method in ("qwen", "claude") and recommendation:
        md += f"\n> :mag: {recommendation}\n"

    if fetch_failed:
        md += "\n:warning: **Could not fetch website** (likely Cloudflare protected). Criteria could not be verified automatically.\n\n"

    md += """
| Criteria | Status | Evidence |
|----------|--------|----------|
"""

    for c in result['criteria']:
        if c['passed'] is None:
            status_icon = ":grey_question:"
        elif c['passed']:
            status_icon = ":white_check_mark:"
        else:
            status_icon = ":x:"

        evidence = c['evidence']
        # Render evidence as a clickable link if it's a URL
        if fetch_method in ("qwen", "claude") and evidence.startswith("http"):
            evidence = f"[{evidence}]({evidence})"

        md += f"| {c['name']} | {status_icon} | {evidence} |\n"

    if ai_metadata:
        md += f"""
**AI-Generated Entry:**
- **Name:** {ai_metadata['name']}
- **Description:** {ai_metadata['description']}
- **Category:** {ai_metadata['category']}
- **Tags:** {', '.join(ai_metadata.get('tags') or []) or 'none'}

"""
        if needs_manual:
            md += ":warning: Will be included in PR but **requires manual verification** of criteria\n"
        else:
            md += ":white_check_mark: Will be included in PR\n"
    elif score >= 2:
        md += "\n:warning: Could not generate AI metadata\n"
    else:
        md += "\n:x: Does not meet minimum criteria (2/3)\n"

    return md


def generate_markdown_results(results_list):
    """Generate markdown formatted results for multiple services"""
    passed = [r for r in results_list if r['score'] >= 2 and r.get('ai_metadata')]
    failed = [r for r in results_list if r['score'] < 2 or not r.get('ai_metadata')]

    md = f"""## Evaluation Results

**Total Submitted:** {len(results_list)}
**Passed (2/3+):** {len(passed)}
**Failed:** {len(failed)}

---

"""

    for result in results_list:
        md += generate_single_result_markdown(result, result.get('ai_metadata'))
        md += "\n---\n\n"

    if passed:
        md += """
## Next Steps

:rocket: **A Pull Request will be automatically created to add the passing services to the README.**

"""
    else:
        md += """
## Next Steps

No services passed the evaluation criteria. Please review and resubmit.
"""

    md += "\n*Evaluated automatically by the Alt Cloud bot*"

    return md


_CRITERIA_KEYS = ('pricing', 'self_service', 'sla')


def _now():
    return datetime.now(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')


def _duplicate_report(match_type, match):
    name = match.get('name', 'Unknown')
    url = match.get('url', '')
    how = {
        'exact_domain': 'the same domain',
        'redirect_domain': 'a domain it redirects to (confirmed via HTTP redirect)',
    }.get(match_type, 'a similar name')
    return (
        '## Duplicate\n\n'
        f'This service is already listed: **[{name}]({url})** shares {how}.\n'
    )


def _suggested_and_name(result, metadata):
    """(suggested dict, display name). Falls back to the scraped company name."""
    if metadata:
        suggested = {
            'name': metadata.get('name'),
            'description': metadata.get('description'),
            'category': metadata.get('category'),
            'tags': list(metadata.get('tags') or []),
        }
        return suggested, metadata.get('name') or result.get('company_name')
    name = result.get('company_name')
    return {'name': name, 'description': None, 'category': None, 'tags': []}, name


def evaluate_row(db, submission_id, clouds):
    """Evaluate one submission row. Returns the status it ended in, or 'skipped'."""
    row = get_submission(db, submission_id)
    if not transition(db, 'submissions', submission_id, 'queued', 'evaluating',
                      actor='evaluate', action='evaluate.start'):
        print(f"Submission {submission_id} is not queued; skipping")
        return 'skipped'
    try:
        kind, match = find_duplicate(row.url, '', clouds=clouds)
        if kind in ('exact_domain', 'redirect_domain'):
            transition(db, 'submissions', submission_id, 'evaluating', 'duplicate',
                       actor='evaluate', action='evaluate.duplicate',
                       fields={'decision': 'duplicate', 'report_md': _duplicate_report(kind, match),
                               'evaluated_at': _now(), 'last_error': None})
            return 'duplicate'

        result = evaluate_service(row.url)
        metadata = result.get('ai_metadata')
        if not metadata:
            metadata = generate_metadata(row.url, result.get('page_content', ''))
        suggested, name = _suggested_and_name(result, metadata)
        if metadata:
            result['ai_metadata'] = metadata
            result['company_name'] = name

        report_md = generate_single_result_markdown(result, result.get('ai_metadata'))
        notes = []
        fuzzy, fuzzy_match = check_clouds_json(normalize_domain(row.url), name or '', clouds)
        if fuzzy == 'fuzzy_name':
            notes.append(f"Possible duplicate of **{fuzzy_match.get('name')}** "
                         f"({fuzzy_match.get('url')}): similar name.")
        wl = find_watchlist_match(row.url)
        if wl:
            notes.append(f"On the watchlist as **{wl.get('name')}** "
                         f"(needed: {wl.get('criteriaNeed', 'see watchlist')}).")
        if notes:
            report_md += '\n---\n\n' + '\n\n'.join(notes) + '\n'

        metadata = metadata or {}
        transition(db, 'submissions', submission_id, 'evaluating', 'evaluated',
                   actor='evaluate', action='evaluate.finish',
                   fields={
                       'name': name,
                       'score': result['score'],
                       'criteria': {k: bool(c['passed']) for k, c in zip(_CRITERIA_KEYS, result['criteria'])},
                       'category': metadata.get('category'),
                       'tags': list(metadata.get('tags') or []),
                       'report_md': report_md,
                       'suggested': suggested,
                       'evaluated_at': _now(),
                       'last_error': None,
                       'decision': 'pending',
                   })
        return 'evaluated'
    except Exception as e:  # fail-open: record the failure, never crash the job
        print(f"Evaluation of submission {submission_id} failed: {e}", file=sys.stderr)
        try:
            transition(db, 'submissions', submission_id, 'evaluating', 'failed',
                       actor='evaluate', action='evaluate.fail',
                       fields={'last_error': f"{type(e).__name__}: {e}"[:500]})
        except Exception as e2:
            print(f"Could not mark submission {submission_id} failed: {e2}", file=sys.stderr)
        return 'failed'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[1])
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--batch', type=int, help='evaluate every queued row of this batch id')
    group.add_argument('--id', type=int, help='evaluate this submission id')
    args = parser.parse_args(argv)

    try:
        db = connect()
        if server_mode_active(db):
            print('INTAKE_RUNNER=server: the server runs intake, nothing to do')
            return 0
        if args.batch is not None:
            ids = [r.id for r in get_batch_submissions(db, args.batch)]
            if not ids:
                print(f"Batch {args.batch} has no submissions")
        else:
            ids = [args.id]
        clouds = load_clouds()
    except Exception as e:
        print(f"Warning: could not start evaluation: {e}", file=sys.stderr)
        return 0

    for sid in ids:
        try:
            outcome = evaluate_row(db, sid, clouds)
        except Exception as e:  # e.g. unknown id or a database outage
            print(f"Warning: submission {sid}: {e}", file=sys.stderr)
            continue
        print(f"Submission {sid}: {outcome}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
