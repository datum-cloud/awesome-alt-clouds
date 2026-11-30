#!/usr/bin/env python3
"""
Evaluate a cloud service submission against the 3 criteria:
1. Transparent Public Pricing - Publicly visible pricing page
2. Usage-based Self-Service - Self-service signup with usage-based billing
3. Production Indicators - Public SLA or status page

Reads URL from ISSUE_BODY environment variable, outputs:
- evaluation_results.md: Markdown formatted results for GitHub comment
- evaluation_score.txt: Score (0-3) for labeling
"""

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
from lib.db import connect  # noqa: E402
from lib.submissions_repo import SubmissionRow, record_evaluation  # noqa: E402
from lib.taxonomy import CATEGORIES as _TAXONOMY_CATEGORIES  # noqa: E402
from lib.fetcher import (  # noqa: E402  re-exported for backward compatibility
    fetch_page,
    fetch_page_with_fallback,
    _jina_markdown_to_soup,
    _soup_has_meaningful_content,
    _probe_url,
)

# Categories available in the awesome list (single source of truth: lib/taxonomy.py)
CATEGORIES = list(_TAXONOMY_CATEGORIES)


def extract_field_from_issue(issue_body, field_name):
    """Extract a field value from the issue body"""
    pattern = rf'\*\*{field_name}:\*\*\s*(.+?)(?:\n|$)'
    match = re.search(pattern, issue_body)
    if match:
        return match.group(1).strip()
    return None


def extract_submission_data(issue_body):
    """Extract all submission data from the issue body"""
    return {
        'name': extract_field_from_issue(issue_body, 'Name'),
        'url': extract_field_from_issue(issue_body, 'URL'),
        'description': extract_field_from_issue(issue_body, 'Description'),
        'category': extract_field_from_issue(issue_body, 'Category'),
        'submitter': extract_field_from_issue(issue_body, 'Submitter'),
    }


def extract_urls_from_issue(issue_body):
    """Extract all submitted URLs from the issue body"""
    urls = []

    # Look for numbered list format: 1. https://...
    numbered_matches = re.findall(r'^\d+\.\s*(https?://[^\s]+)', issue_body, re.MULTILINE)
    if numbered_matches:
        urls.extend(numbered_matches)

    # Fallback: Look for **URL:** pattern (single URL format)
    if not urls:
        match = re.search(r'\*\*URL:\*\*\s*(https?://[^\s]+)', issue_body)
        if match:
            urls.append(match.group(1).strip())

    # Last fallback: find any URLs
    if not urls:
        urls = re.findall(r'https?://[^\s\)]+', issue_body)

    # Clean and deduplicate
    cleaned_urls = []
    seen = set()
    for url in urls:
        url = url.strip().rstrip('.,;:')
        if url not in seen and 'github.com' not in url:
            seen.add(url)
            cleaned_urls.append(url)

    return cleaned_urls[:5]  # Max 5 URLs


def find_link_matching(soup, base_url, patterns):
    """Find a link on the page matching any of the given patterns"""
    if not soup:
        return None

    for pattern in patterns:
        # Check href attributes
        for a in soup.find_all('a', href=True):
            href = a['href'].lower()
            text = a.get_text().lower()
            if pattern in href or pattern in text:
                return urljoin(base_url, a['href'])

    return None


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
        sla_patterns = ['sla', 'service level', '99.9%', '99.99%', 'uptime guarantee']

        for pattern in sla_patterns:
            if pattern in text:
                result['passed'] = True
                result['evidence'] = f'SLA mentioned on website'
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
            response = requests.head(status_url, timeout=5, allow_redirects=True)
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
    if LLM_PROVIDER == "qwen":
        return generate_metadata_with_qwen(url, page_content)
    return generate_metadata_with_claude(url, page_content)


def evaluate_with_llm(url):
    """Dispatch last-resort LLM evaluation to the provider selected by LLM_PROVIDER."""
    if LLM_PROVIDER == "qwen":
        return evaluate_with_qwen(url)
    return evaluate_with_claude(url)


def evaluate_service(url):
    """Evaluate a service against all 3 criteria using the fetch cascade."""
    print(f"Evaluating: {url}")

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


def record_evaluations(results_list, issue_number, report_md):
    """Record each evaluated URL as a pending submission in the database.

    Fail-open: any error (no database configured, Turso down, ...) is logged as
    a warning and swallowed, so it never changes the script's outputs or exit code.
    """
    try:
        db = connect()
        evaluated_at = datetime.now(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')
        number = int(issue_number) if str(issue_number).isdigit() else None
        for result in results_list:
            metadata = result.get('ai_metadata') or {}
            record_evaluation(db, SubmissionRow(
                issue_number=number,
                url=result['url'],
                evaluated_at=evaluated_at,
                name=metadata.get('name') or result.get('company_name'),
                score=result['score'],
                criteria={
                    key: bool(c['passed']) for key, c in zip(_CRITERIA_KEYS, result['criteria'])
                },
                category=metadata.get('category'),
                tags=list(metadata.get('tags') or []),
                report_md=report_md,
            ))
    except Exception as e:
        print(f"Warning: could not record evaluation in the database: {e}", file=sys.stderr)


def main():
    # Get issue body from environment
    issue_body = os.environ.get('ISSUE_BODY', '')
    issue_number = os.environ.get('ISSUE_NUMBER', '')

    # Check for admin override
    admin_approved = os.environ.get('ADMIN_APPROVED', '').lower() == 'true'
    admin_score_override = os.environ.get('ADMIN_SCORE_OVERRIDE', '')
    admin_target_url = os.environ.get('ADMIN_TARGET_URL', 'all').strip()

    if admin_approved:
        print("=== ADMIN APPROVAL MODE ===")
        if admin_target_url and admin_target_url != 'all':
            print(f"Target URL: {admin_target_url}")
        if admin_score_override:
            print(f"Score override: {admin_score_override}")

    if not issue_body:
        print("Error: ISSUE_BODY environment variable not set")
        sys.exit(1)

    # Extract URLs from issue
    urls = extract_urls_from_issue(issue_body)

    if not urls:
        # Write error results
        with open('evaluation_results.md', 'w') as f:
            f.write("## Evaluation Error\n\nCould not extract any URLs from submission. Please ensure URLs are properly formatted.")
        with open('evaluation_score.txt', 'w') as f:
            f.write('0')
        sys.exit(0)

    print(f"Found {len(urls)} URL(s) to evaluate")

    # Filter URLs if admin specified a target
    if admin_approved and admin_target_url and admin_target_url.lower() != 'all':
        target = admin_target_url.lower()
        # Remove protocol if present for matching
        if target.startswith('http://') or target.startswith('https://'):
            target = urlparse(target).netloc
        # Remove www. prefix for matching
        target = target.replace('www.', '')

        filtered_urls = []
        for url in urls:
            url_domain = urlparse(url).netloc.replace('www.', '').lower()
            if target in url_domain or url_domain in target:
                filtered_urls.append(url)

        if filtered_urls:
            print(f"Admin targeting specific URL: {admin_target_url}")
            print(f"Matched URLs: {filtered_urls}")
            urls = filtered_urls
        else:
            print(f"ERROR: No URLs matched target '{admin_target_url}'")
            print(f"Available URLs: {urls}")
            with open('evaluation_results.md', 'w') as f:
                f.write(f"## Approval Error\n\nNo URLs matched target `{admin_target_url}`.\n\nAvailable URLs in this submission:\n")
                for u in urls:
                    f.write(f"- {u}\n")
            with open('evaluation_score.txt', 'w') as f:
                f.write('0')
            sys.exit(0)

    # Evaluate each URL
    results_list = []
    passing_services = []

    for url in urls:
        print(f"\n--- Evaluating: {url} ---")

        # Evaluate against criteria (fetch cascade is handled inside evaluate_service)
        result = evaluate_service(url)

        # Apply admin score override if provided
        if admin_approved and admin_score_override:
            original_score = result['score']
            result['score'] = int(admin_score_override)
            result['admin_override'] = True
            print(f"Admin override: {original_score}/3 -> {result['score']}/3")

        should_pass = admin_approved or result['score'] >= 2

        if should_pass:
            # LLM fallback already generated metadata — use it directly
            if result.get('fetch_method') in ('qwen', 'claude') and result.get('ai_metadata'):
                ai_metadata = result['ai_metadata']
                result['company_name'] = ai_metadata['name']
                passing_services.append({
                    'name': ai_metadata['name'],
                    'url': url,
                    'description': ai_metadata['description'],
                    'category': ai_metadata['category'],
                    'tags': ai_metadata.get('tags', []),
                    'score': result['score'],
                    'needs_manual_review': result.get('needs_manual_review', False),
                    'admin_approved': admin_approved,
                })
            else:
                # Scraped successfully — call the selected LLM for metadata
                page_content = result.get('page_content', '')
                ai_metadata = generate_metadata(url, page_content)
                if ai_metadata:
                    result['company_name'] = ai_metadata['name']
                    result['ai_metadata'] = ai_metadata
                    passing_services.append({
                        'name': ai_metadata['name'],
                        'url': url,
                        'description': ai_metadata['description'],
                        'category': ai_metadata['category'],
                        'tags': ai_metadata.get('tags', []),
                        'score': result['score'],
                        'needs_manual_review': False if admin_approved else result.get('needs_manual_review', False),
                        'admin_approved': admin_approved,
                    })
                elif admin_approved:
                    fallback_name = result['company_name']
                    print(f"Warning: LLM metadata call failed, using fallback for {fallback_name}")
                    passing_services.append({
                        'name': fallback_name,
                        'url': url,
                        'description': "Cloud service provider.",
                        'category': 'Infrastructure Clouds',
                        'tags': [],
                        'score': result['score'],
                        'needs_manual_review': True,
                        'admin_approved': admin_approved,
                    })
                    result['ai_metadata'] = {
                        'name': fallback_name,
                        'description': 'Cloud service provider.',
                        'category': 'Infrastructure Clouds',
                        'fallback': True,
                    }

        results_list.append(result)
        print(f"Score: {result['score']}/3")

    # Calculate max score for labeling
    max_score = max(r['score'] for r in results_list) if results_list else 0

    # Write results (only in non-admin mode to avoid duplicate comments)
    if not admin_approved:
        report_md = generate_markdown_results(results_list)
        with open('evaluation_results.md', 'w') as f:
            f.write(report_md)
        # Admin re-runs skip this: they have no report and must not overwrite the
        # original evaluation (approve_submission.py records the decision itself).
        record_evaluations(results_list, issue_number, report_md)

    with open('evaluation_score.txt', 'w') as f:
        f.write(str(max_score))

    # Save submission data for PR creation (if any services passed)
    if passing_services:
        submission_data = {
            'services': passing_services,
            'issue_number': issue_number,
        }
        with open('submission_data.json', 'w') as f:
            json.dump(submission_data, f, indent=2)
        print(f"\n{len(passing_services)} service(s) saved for PR creation")

    print(f"\nEvaluation complete. {len(passing_services)}/{len(urls)} passed.")


if __name__ == "__main__":
    main()
