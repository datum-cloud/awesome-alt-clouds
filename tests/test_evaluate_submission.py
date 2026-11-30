# tests/test_evaluate_submission.py
import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'scripts'))

import requests
import pytest
from contextlib import ExitStack
from unittest.mock import patch, MagicMock, call
from bs4 import BeautifulSoup

import evaluate_submission as ev


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_response(text, status=200):
    mock = MagicMock()
    mock.text = text
    mock.status_code = status
    mock.url = "https://example.com"
    mock.raise_for_status = MagicMock()
    return mock


# ---------------------------------------------------------------------------
# fetch_page_with_fallback
# ---------------------------------------------------------------------------

class TestFetchPageWithFallback:

    def test_returns_requests_result_when_requests_succeeds(self):
        html = '<html><body><p>Hello</p></body></html>'
        mock_resp = _make_response(html)
        with patch('requests.get', return_value=mock_resp):
            soup, final_url, method = ev.fetch_page_with_fallback('https://example.com')
        assert soup is not None
        assert method == 'requests'

    def test_falls_back_to_jina_when_requests_fails(self):
        # Jina markdown mode returns rendered content with markdown links
        markdown = (
            'Title: Example Cloud\n\n'
            'URL Source: https://example.com\n\n'
            'Markdown Content:\n'
            'Welcome to Example Cloud. We provide infrastructure services.\n'
            '[Pricing](https://example.com/pricing) starts at $9/mo.\n'
            '[Sign up](https://example.com/signup) today for transparent pricing.\n'
            'Our platform offers reliable cloud infrastructure with guaranteed uptime.\n'
        )

        def side_effect(url, **kwargs):
            if 'r.jina.ai' in url:
                return _make_response(markdown)
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            soup, final_url, method = ev.fetch_page_with_fallback('https://example.com')

        assert soup is not None
        assert method == 'jina'

    def test_returns_none_triple_when_both_fail(self):
        def side_effect(url, **kwargs):
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            soup, final_url, method = ev.fetch_page_with_fallback('https://example.com')

        assert soup is None
        assert final_url is None
        assert method is None

    def test_jina_url_is_correct(self):
        captured = []

        def side_effect(url, **kwargs):
            captured.append(url)
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            ev.fetch_page_with_fallback('https://example.com/path')

        assert any('r.jina.ai' in u and 'example.com' in u for u in captured)

    def test_jina_tries_markdown_mode_first(self):
        """Jina markdown mode (which renders JS) should be tried before HTML mode."""
        captured_calls = []

        def side_effect(url, **kwargs):
            if 'r.jina.ai' in url:
                headers = kwargs.get('headers', {})
                mode = 'html' if headers.get('X-Return-Format') == 'html' else 'markdown'
                captured_calls.append(mode)
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            ev.fetch_page_with_fallback('https://example.com')

        assert captured_calls, "Jina was never called"
        assert captured_calls[0] == 'markdown', f"Expected markdown first, got: {captured_calls}"

    def test_jina_is_tried_before_requests(self):
        """Jina must be the first attempt in the cascade."""
        call_order = []

        def side_effect(url, **kwargs):
            if 'r.jina.ai' in url:
                call_order.append('jina')
            else:
                call_order.append('requests')
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            ev.fetch_page_with_fallback('https://example.com')

        assert call_order[0] == 'jina', f"Expected jina first, got: {call_order}"


# ---------------------------------------------------------------------------
# evaluate_with_qwen
# ---------------------------------------------------------------------------

class TestEvaluateWithQwen:

    def _make_qwen_response(self, json_text):
        """Build a fake openai ChatCompletion with a message."""
        msg = MagicMock()
        msg.content = json_text
        choice = MagicMock()
        choice.message = msg
        response = MagicMock()
        response.choices = [choice]
        return response

    def _stub_qwen(self, mock_client):
        """Return an ExitStack that stubs QWEN_BASE_URL and openai.OpenAI."""
        mock_openai = MagicMock()
        mock_openai.OpenAI.return_value = mock_client
        stack = ExitStack()
        stack.enter_context(patch.dict(os.environ, {'QWEN_BASE_URL': 'http://fake-qwen'}))
        stack.enter_context(patch.dict(sys.modules, {'openai': mock_openai}))
        return stack

    def test_returns_structured_result_on_success(self):
        json_payload = '''{
            "criteria": [
                {"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"},
                {"name": "Usage-based Self-Service", "passed": true, "evidence": "https://example.com/signup"},
                {"name": "Production Indicators", "passed": true, "evidence": "https://status.example.com"}
            ],
            "name": "Example Cloud",
            "description": "Provides cloud infrastructure for developers.",
            "category": "Infrastructure Clouds",
            "recommendation": "Pricing and status page found — looks legit"
        }'''

        mock_client = MagicMock()
        mock_client.chat.completions.create.return_value = self._make_qwen_response(json_payload)

        with self._stub_qwen(mock_client):
            result = ev.evaluate_with_qwen('https://example.com')

        assert result is not None
        assert result['score'] == 3
        assert result['name'] == 'Example Cloud'
        assert result['fetch_method'] == 'qwen'
        assert result['recommendation'] == 'Pricing and status page found — looks legit'
        assert result['criteria'][0]['evidence'] == 'https://example.com/pricing'

    def test_returns_none_when_no_base_url(self):
        env = {k: v for k, v in os.environ.items() if k != 'QWEN_BASE_URL'}
        with patch.dict(os.environ, env, clear=True):
            result = ev.evaluate_with_qwen('https://example.com')
        assert result is None

    def test_returns_none_on_api_error(self):
        mock_client = MagicMock()
        mock_client.chat.completions.create.side_effect = Exception('API error')

        with self._stub_qwen(mock_client):
            result = ev.evaluate_with_qwen('https://example.com')

        assert result is None

    def test_score_calculated_from_criteria(self):
        json_payload = '''{
            "criteria": [
                {"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"},
                {"name": "Usage-based Self-Service", "passed": false, "evidence": "Not found"},
                {"name": "Production Indicators", "passed": true, "evidence": "https://status.example.com"}
            ],
            "name": "Example Cloud",
            "description": "Provides cloud infrastructure.",
            "category": "Infrastructure Clouds",
            "recommendation": "Partial — signup process unclear"
        }'''

        mock_client = MagicMock()
        mock_client.chat.completions.create.return_value = self._make_qwen_response(json_payload)

        with self._stub_qwen(mock_client):
            result = ev.evaluate_with_qwen('https://example.com')

        assert result['score'] == 2

    def test_invalid_category_defaults_to_infrastructure(self):
        json_payload = '''{
            "criteria": [
                {"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"},
                {"name": "Usage-based Self-Service", "passed": true, "evidence": "https://example.com/signup"},
                {"name": "Production Indicators", "passed": true, "evidence": "https://status.example.com"}
            ],
            "name": "Example Cloud",
            "description": "Provides cloud infrastructure.",
            "category": "Not A Real Category",
            "recommendation": "Looks good"
        }'''

        mock_client = MagicMock()
        mock_client.chat.completions.create.return_value = self._make_qwen_response(json_payload)

        with self._stub_qwen(mock_client):
            result = ev.evaluate_with_qwen('https://example.com')

        assert result['category'] == 'Infrastructure Clouds'


# ---------------------------------------------------------------------------
# evaluate_with_claude
# ---------------------------------------------------------------------------

class TestEvaluateWithClaude:

    def _make_claude_response(self, json_text):
        """Build a fake Anthropic messages response."""
        content_block = MagicMock()
        content_block.text = json_text
        response = MagicMock()
        response.content = [content_block]
        return response

    def _stub_claude(self, mock_client):
        """Return an ExitStack that stubs ANTHROPIC_API_KEY and anthropic.Anthropic."""
        fake_anthropic = MagicMock()
        fake_anthropic.Anthropic.return_value = mock_client
        stack = ExitStack()
        stack.enter_context(patch.object(ev, 'ANTHROPIC_API_KEY', 'mock-api-key'))
        stack.enter_context(patch.dict(sys.modules, {'anthropic': fake_anthropic}))
        return stack

    def test_returns_structured_result_on_success(self):
        json_payload = '''{
            "criteria": [
                {"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"},
                {"name": "Usage-based Self-Service", "passed": true, "evidence": "https://example.com/signup"},
                {"name": "Production Indicators", "passed": true, "evidence": "https://status.example.com"}
            ],
            "name": "Example Cloud",
            "description": "Provides cloud infrastructure for developers.",
            "category": "Infrastructure Clouds",
            "recommendation": "Pricing and status page found — looks legit"
        }'''

        mock_client = MagicMock()
        mock_client.messages.create.return_value = self._make_claude_response(json_payload)

        with self._stub_claude(mock_client):
            result = ev.evaluate_with_claude('https://example.com')

        assert result is not None
        assert result['score'] == 3
        assert result['name'] == 'Example Cloud'
        assert result['fetch_method'] == 'claude'
        assert result['recommendation'] == 'Pricing and status page found — looks legit'
        assert result['criteria'][0]['evidence'] == 'https://example.com/pricing'

    def test_returns_none_when_no_api_key(self):
        with patch.object(ev, 'ANTHROPIC_API_KEY', None):
            result = ev.evaluate_with_claude('https://example.com')
        assert result is None

    def test_returns_none_on_api_error(self):
        mock_client = MagicMock()
        mock_client.messages.create.side_effect = Exception('API error')

        with self._stub_claude(mock_client):
            result = ev.evaluate_with_claude('https://example.com')

        assert result is None

    def test_score_calculated_from_criteria(self):
        json_payload = '''{
            "criteria": [
                {"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"},
                {"name": "Usage-based Self-Service", "passed": false, "evidence": "Not found"},
                {"name": "Production Indicators", "passed": true, "evidence": "https://status.example.com"}
            ],
            "name": "Example Cloud",
            "description": "Provides cloud infrastructure.",
            "category": "Infrastructure Clouds",
            "recommendation": "Partial — signup process unclear"
        }'''

        mock_client = MagicMock()
        mock_client.messages.create.return_value = self._make_claude_response(json_payload)

        with self._stub_claude(mock_client):
            result = ev.evaluate_with_claude('https://example.com')

        assert result['score'] == 2

    def test_invalid_category_defaults_to_infrastructure(self):
        json_payload = '''{
            "criteria": [
                {"name": "Transparent Public Pricing", "passed": true, "evidence": "https://example.com/pricing"},
                {"name": "Usage-based Self-Service", "passed": true, "evidence": "https://example.com/signup"},
                {"name": "Production Indicators", "passed": true, "evidence": "https://status.example.com"}
            ],
            "name": "Example Cloud",
            "description": "Provides cloud infrastructure.",
            "category": "Not A Real Category",
            "recommendation": "Looks good"
        }'''

        mock_client = MagicMock()
        mock_client.messages.create.return_value = self._make_claude_response(json_payload)

        with self._stub_claude(mock_client):
            result = ev.evaluate_with_claude('https://example.com')

        assert result['category'] == 'Infrastructure Clouds'


# ---------------------------------------------------------------------------
# LLM provider dispatch
# ---------------------------------------------------------------------------

class TestLlmDispatch:

    def test_evaluate_with_llm_routes_to_qwen(self):
        with patch.object(ev, 'LLM_PROVIDER', 'qwen'):
            with patch.object(ev, 'evaluate_with_qwen', return_value='qwen-result') as mock_qwen:
                with patch.object(ev, 'evaluate_with_claude') as mock_claude:
                    result = ev.evaluate_with_llm('https://example.com')
        mock_qwen.assert_called_once_with('https://example.com')
        mock_claude.assert_not_called()
        assert result == 'qwen-result'

    def test_evaluate_with_llm_routes_to_claude_by_default(self):
        with patch.object(ev, 'LLM_PROVIDER', 'claude'):
            with patch.object(ev, 'evaluate_with_claude', return_value='claude-result') as mock_claude:
                with patch.object(ev, 'evaluate_with_qwen') as mock_qwen:
                    result = ev.evaluate_with_llm('https://example.com')
        mock_claude.assert_called_once_with('https://example.com')
        mock_qwen.assert_not_called()
        assert result == 'claude-result'

    def test_generate_metadata_routes_to_qwen(self):
        with patch.object(ev, 'LLM_PROVIDER', 'qwen'):
            with patch.object(ev, 'generate_metadata_with_qwen', return_value={'name': 'Q'}) as mock_qwen:
                with patch.object(ev, 'generate_metadata_with_claude') as mock_claude:
                    result = ev.generate_metadata('https://example.com', 'content')
        mock_qwen.assert_called_once_with('https://example.com', 'content')
        mock_claude.assert_not_called()
        assert result == {'name': 'Q'}

    def test_generate_metadata_routes_to_claude_by_default(self):
        with patch.object(ev, 'LLM_PROVIDER', 'claude'):
            with patch.object(ev, 'generate_metadata_with_claude', return_value={'name': 'C'}) as mock_claude:
                with patch.object(ev, 'generate_metadata_with_qwen') as mock_qwen:
                    result = ev.generate_metadata('https://example.com', 'content')
        mock_claude.assert_called_once_with('https://example.com', 'content')
        mock_qwen.assert_not_called()
        assert result == {'name': 'C'}


# ---------------------------------------------------------------------------
# generate_single_result_markdown — web search path
# ---------------------------------------------------------------------------

class TestGenerateSingleResultMarkdownQwen:

    def _ws_result(self, score=3):
        return {
            'url': 'https://example.com',
            'company_name': 'Example Cloud',
            'score': score,
            'fetch_method': 'qwen',
            'needs_manual_review': score < 3,
            'recommendation': 'Pricing and status page found — looks legit',
            'criteria': [
                {'name': 'Transparent Public Pricing', 'passed': True,  'evidence': 'https://example.com/pricing'},
                {'name': 'Usage-based Self-Service',    'passed': True,  'evidence': 'https://example.com/signup'},
                {'name': 'Production Indicators',       'passed': True,  'evidence': 'https://status.example.com'},
            ],
            'fetch_failed': False,
        }

    def _ws_ai_metadata(self):
        return {
            'name': 'Example Cloud',
            'description': 'Provides cloud infrastructure.',
            'category': 'Infrastructure Clouds',
        }

    def test_recommendation_line_appears_in_comment(self):
        result = self._ws_result()
        md = ev.generate_single_result_markdown(result, self._ws_ai_metadata())
        assert 'Pricing and status page found' in md

    def test_evidence_urls_rendered_as_markdown_links(self):
        result = self._ws_result()
        md = ev.generate_single_result_markdown(result, self._ws_ai_metadata())
        assert '[https://example.com/pricing](https://example.com/pricing)' in md

    def test_llm_badge_present(self):
        result = self._ws_result()
        md = ev.generate_single_result_markdown(result, self._ws_ai_metadata())
        assert 'verified via llm' in md.lower()

    def test_non_url_evidence_rendered_as_plain_text(self):
        result = self._ws_result(score=1)
        result['criteria'][1]['passed'] = False
        result['criteria'][1]['evidence'] = 'Not found'
        md = ev.generate_single_result_markdown(result, self._ws_ai_metadata())
        assert 'Not found' in md
        # Should NOT wrap plain text in a Markdown link
        assert '[Not found' not in md

    def test_existing_requests_path_unchanged(self):
        result = {
            'url': 'https://example.com',
            'company_name': 'Example Cloud',
            'score': 3,
            'fetch_method': 'requests',
            'fetch_failed': False,
            'criteria': [
                {'name': 'Transparent Public Pricing', 'passed': True,  'evidence': 'Pricing page found at https://example.com/pricing'},
                {'name': 'Usage-based Self-Service',    'passed': True,  'evidence': 'Self-service signup available'},
                {'name': 'Production Indicators',       'passed': True,  'evidence': 'Status page found: https://status.example.com'},
            ],
        }
        md = ev.generate_single_result_markdown(result, self._ws_ai_metadata())
        # Recommendation block should NOT appear for non-websearch results
        assert 'Pricing and status page found' not in md


# ---------------------------------------------------------------------------
# evaluate_service — cascade integration
# ---------------------------------------------------------------------------

class TestEvaluateServiceCascade:

    def test_uses_requests_when_it_succeeds(self):
        html = '<html><body><a href="/pricing">Pricing $9/mo</a><a href="/signup">Sign up</a></body></html>'
        mock_resp = _make_response(html)
        with patch('requests.get', return_value=mock_resp):
            result = ev.evaluate_service('https://example.com')
        assert result['fetch_method'] == 'requests'
        assert result['fetch_failed'] is False

    def test_uses_jina_when_requests_fails(self):
        markdown = (
            'Title: Example Cloud\n\n'
            'URL Source: https://example.com\n\n'
            'Markdown Content:\n'
            'Welcome to Example Cloud. We provide infrastructure services.\n'
            '[Pricing](https://example.com/pricing) starts at $9/mo.\n'
            '[Sign up](https://example.com/signup) today for transparent pricing.\n'
            'Our platform offers reliable cloud infrastructure with a public SLA and 99.9% uptime.\n'
        )

        def side_effect(url, **kwargs):
            if 'r.jina.ai' in url:
                return _make_response(markdown)
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            result = ev.evaluate_service('https://example.com')

        assert result['fetch_method'] == 'jina'
        assert result['fetch_failed'] is False

    @pytest.mark.parametrize('provider_method', ['qwen', 'claude'])
    def test_calls_llm_fallback_when_both_scrapers_fail(self, provider_method):
        ws_result = {
            'criteria': [
                {'name': 'Transparent Public Pricing', 'passed': True, 'evidence': 'https://example.com/pricing'},
                {'name': 'Usage-based Self-Service', 'passed': True, 'evidence': 'https://example.com/signup'},
                {'name': 'Production Indicators', 'passed': True, 'evidence': 'https://status.example.com'},
            ],
            'score': 3,
            'name': 'Example Cloud',
            'description': 'Provides cloud infrastructure.',
            'category': 'Infrastructure Clouds',
            'recommendation': 'Pricing and status page found — looks legit',
            'fetch_method': provider_method,
        }

        def side_effect(url, **kwargs):
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            with patch.object(ev, 'evaluate_with_llm', return_value=ws_result) as mock_ws:
                result = ev.evaluate_service('https://example.com')

        mock_ws.assert_called_once_with('https://example.com')
        assert result['fetch_method'] == provider_method
        assert result['ai_metadata']['name'] == 'Example Cloud'
        assert result['recommendation'] == 'Pricing and status page found — looks legit'

    def test_falls_back_to_fetch_failed_when_all_stages_fail(self):
        def side_effect(url, **kwargs):
            raise requests.exceptions.ConnectionError('blocked')

        with patch('requests.get', side_effect=side_effect):
            with patch.object(ev, 'evaluate_with_llm', return_value=None):
                result = ev.evaluate_service('https://example.com')

        assert result['fetch_failed'] is True
        assert result['fetch_method'] is None

    def test_result_includes_page_content_when_scraped(self):
        html = '<html><body><p>Hello world</p></body></html>'
        with patch('requests.get', return_value=_make_response(html)):
            result = ev.evaluate_service('https://example.com')
        assert 'page_content' in result
        assert 'Hello world' in result['page_content']


# ---------------------------------------------------------------------------
# Metadata retry + fail-open fallback (#429)
# ---------------------------------------------------------------------------

class TestGenerateMetadataRetry:
    GOOD = {'name': 'X', 'description': 'Provides x.', 'category': 'Infrastructure Clouds', 'tags': []}

    @pytest.fixture(autouse=True)
    def _public_url(self):
        with patch.object(ev, 'assert_public_url', return_value=None):
            yield

    def test_retries_once_when_first_call_returns_none(self):
        with patch.object(ev, 'LLM_PROVIDER', 'claude'):
            with patch.object(ev, 'generate_metadata_with_claude', side_effect=[None, self.GOOD]) as m:
                assert ev.generate_metadata('https://x.com', 'c') == self.GOOD
                assert m.call_count == 2

    def test_returns_none_after_two_failures(self):
        with patch.object(ev, 'LLM_PROVIDER', 'claude'):
            with patch.object(ev, 'generate_metadata_with_claude', return_value=None) as m:
                assert ev.generate_metadata('https://x.com', 'c') is None
                assert m.call_count == 2


class TestClaudeMetadataParsing:
    def _run(self, reply):
        client = MagicMock()
        client.messages.create.return_value.content = [MagicMock(text=reply)]
        fake = MagicMock()
        fake.Anthropic.return_value = client
        with patch.object(ev, 'ANTHROPIC_API_KEY', 'k'):
            with patch.dict(sys.modules, {'anthropic': fake}):
                return ev.generate_metadata_with_claude('https://x.com', 'page ' * 50)

    def test_prose_wrapped_json_is_parsed(self):
        reply = 'Sure! {"name": "X", "description": "Provides x.", "category": "Infrastructure Clouds", "tags": []}'
        assert self._run(reply)['name'] == 'X'

    def test_empty_reply_returns_none(self):
        assert self._run('') is None


# ---------------------------------------------------------------------------
# DB-keyed evaluation job: main(--batch / --id)
# ---------------------------------------------------------------------------

from lib.db import apply_migrations, connect  # noqa: E402
from lib.intake_repo import get_submission  # noqa: E402

_MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'db', 'migrations'))

_RESULT = {
    'url': 'https://acme.example/',
    'company_name': 'Acme',
    'score': 2,
    'criteria': [
        {'name': 'Transparent Public Pricing', 'passed': True, 'evidence': 'x'},
        {'name': 'Usage-based Self-Service', 'passed': True, 'evidence': 'x'},
        {'name': 'Production Indicators', 'passed': False, 'evidence': 'x'},
    ],
    'fetch_failed': False,
    'fetch_method': 'requests',
    'page_content': 'page',
}
_METADATA = {
    'name': 'Acme Cloud',
    'description': 'Hosts things.',
    'category': 'Infrastructure Clouds',
    'tags': ['gpu'],
}
_OLD = '2020-01-01T00:00:00Z'


@pytest.fixture
def job(tmp_path, monkeypatch):
    """A migrated sqlite DB with one batch of queued rows; returns (db, run)."""
    url = f'file:{tmp_path}/t.db'
    db = connect(url)
    apply_migrations(db, _MIGRATIONS)
    db.execute("INSERT INTO submission_batches (id, token, source, created_at) VALUES (1, 't', 'form', ?)", (_OLD,))
    for i in (1, 2):
        db.execute(
            "INSERT INTO submissions (id, url, evaluated_at, batch_id, status, status_changed_at)"
            " VALUES (?, ?, ?, 1, 'queued', ?)",
            (i, f'https://acme{i}.example/', _OLD, _OLD),
        )
    for var in ('DATA_ENV', 'TURSO_ORG', 'TURSO_AUTH_TOKEN', 'ISSUE_BODY'):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv('TURSO_DATABASE_URL', url)
    monkeypatch.chdir(tmp_path)

    def run(argv, evaluate=None, metadata=None, dup=(None, None)):
        with patch.object(ev, 'evaluate_service', evaluate or (lambda u: dict(_RESULT, url=u))), \
                patch.object(ev, 'generate_metadata', metadata or (lambda u, c=None: dict(_METADATA))), \
                patch.object(ev, 'find_duplicate', return_value=dup):
            return ev.main(argv)

    return db, run


def _audit(db, sid):
    return [
        r['action'] for r in db.execute(
            "SELECT action FROM audit_log WHERE target_type='submission' AND target_id=? ORDER BY id", (sid,)
        )
    ]


def test_evaluate_batch_sets_evaluated_with_suggestions(job):
    db, run = job
    assert run(['--batch', '1']) == 0
    sub = get_submission(db, 1)
    assert sub.status == 'evaluated'
    assert sub.score == 2
    assert sub.criteria == {'pricing': True, 'self_service': True, 'sla': False}
    assert sub.name == 'Acme Cloud'
    assert sub.category == 'Infrastructure Clouds'
    assert sub.tags == ['gpu']
    assert sub.suggested == _METADATA
    assert sub.report_md and 'Acme' in sub.report_md
    assert sub.decision == 'pending'  # legacy column stays consistent with 'evaluated'
    assert sub.last_error is None
    assert sub.evaluated_at != _OLD and sub.evaluated_at.endswith('Z')  # real evaluation time
    assert get_submission(db, 2).status == 'evaluated'
    assert _audit(db, 1) == ['evaluate.start', 'evaluate.finish']


def test_evaluate_single_id(job):
    db, run = job
    run(['--id', '2'])
    assert get_submission(db, 1).status == 'queued'
    assert get_submission(db, 2).status == 'evaluated'


def test_evaluate_marks_duplicate(job):
    db, run = job
    calls = []

    def evaluate(u):
        calls.append(u)
        return dict(_RESULT, url=u)

    run(['--id', '1'], evaluate=evaluate, dup=('exact_domain', {'name': 'Fly.io', 'url': 'https://fly.io'}))
    sub = get_submission(db, 1)
    assert sub.status == 'duplicate'
    assert sub.decision == 'duplicate'
    assert 'Fly.io' in sub.report_md
    assert calls == []  # no LLM / fetch spend on a duplicate
    assert sub.evaluated_at != _OLD


def test_evaluate_exception_marks_failed_exit_0(job):
    db, run = job

    def boom(u):
        raise RuntimeError('fetch exploded')

    assert run(['--batch', '1'], evaluate=boom) == 0
    for i in (1, 2):
        sub = get_submission(db, i)
        assert sub.status == 'failed'
        assert 'fetch exploded' in sub.last_error
    assert _audit(db, 1) == ['evaluate.start', 'evaluate.fail']


def test_evaluate_private_url_marks_failed(job):
    db, run = job
    from lib.fetcher import UnsafeUrlError

    def refuse(u):
        raise UnsafeUrlError('resolves to a private address')

    assert run(['--id', '1'], evaluate=refuse) == 0
    assert get_submission(db, 1).status == 'failed'


def test_evaluate_skips_row_not_queued(job):
    db, run = job
    db.execute("UPDATE submissions SET status = 'evaluated' WHERE id = 1")
    seen = []

    def evaluate(u):
        seen.append(u)
        return dict(_RESULT, url=u)

    run(['--id', '1'], evaluate=evaluate)
    assert seen == []
    assert get_submission(db, 1).status == 'evaluated'
    assert _audit(db, 1) == []


def test_metadata_failure_still_evaluates_with_fallback_name(job):
    db, run = job
    run(['--id', '1'], metadata=lambda u, c=None: None)
    sub = get_submission(db, 1)
    assert sub.status == 'evaluated'
    assert sub.name == 'Acme'
    assert sub.suggested['name'] == 'Acme'


def test_llm_fallback_metadata_is_reused(job):
    db, run = job
    res = dict(_RESULT, fetch_method='claude', ai_metadata=dict(_METADATA, name='From LLM'))

    def no_meta(u, c=None):
        raise AssertionError('must not call generate_metadata again')

    run(['--id', '1'], evaluate=lambda u: dict(res, url=u), metadata=no_meta)
    assert get_submission(db, 1).name == 'From LLM'


def test_main_requires_batch_or_id(job):
    _, run = job
    with pytest.raises(SystemExit):
        run([])


def test_no_issue_body_parsing_left():
    for name in ('extract_urls_from_issue', 'extract_submission_data', 'extract_field_from_issue'):
        assert not hasattr(ev, name), name
