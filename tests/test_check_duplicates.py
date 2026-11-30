# tests/test_check_duplicates.py
import sys
import os
import json
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'scripts'))

import pytest
from unittest.mock import patch, MagicMock

import check_duplicates as cd


# ---------------------------------------------------------------------------
# normalize_domain
# ---------------------------------------------------------------------------

class TestNormalizeDomain:

    def test_strips_https_and_www(self):
        assert cd.normalize_domain('https://www.stripe.com/billing?ref=x') == 'stripe.com'

    def test_strips_http(self):
        assert cd.normalize_domain('http://example.com') == 'example.com'

    def test_strips_trailing_path(self):
        assert cd.normalize_domain('https://fly.io/docs/') == 'fly.io'

    def test_strips_query_string(self):
        assert cd.normalize_domain('https://render.com?foo=bar') == 'render.com'

    def test_bare_domain_unchanged(self):
        assert cd.normalize_domain('example.com') == 'example.com'

    def test_returns_empty_string_on_invalid_url(self):
        assert cd.normalize_domain('not a url') == ''

    def test_strips_www_only(self):
        assert cd.normalize_domain('www.example.com') == 'example.com'

    def test_uppercase_scheme(self):
        assert cd.normalize_domain('HTTPS://EXAMPLE.COM') == 'example.com'

    def test_strips_port(self):
        assert cd.normalize_domain('https://example.com:8080/path') == 'example.com'


class TestSharedFixtureParity:
    """tests/fixtures/intake/domains.json is also asserted from src/lib/intake/duplicates.test.ts."""

    _FIXTURE = json.load(open(os.path.join(os.path.dirname(__file__), 'fixtures', 'intake', 'domains.json')))

    @pytest.mark.parametrize('raw,expected', _FIXTURE['domains'])
    def test_domain(self, raw, expected):
        assert cd.normalize_domain(raw) == expected

    @pytest.mark.parametrize('raw,expected', _FIXTURE['names'])
    def test_name(self, raw, expected):
        assert cd.normalize_name(raw) == expected


# ---------------------------------------------------------------------------
# normalize_name
# ---------------------------------------------------------------------------

class TestNormalizeName:

    def test_lowercases(self):
        assert cd.normalize_name('ZeroTier') == 'zerotier'

    def test_strips_noise_words(self):
        assert cd.normalize_name('ZeroTier Labs') == 'zerotier'

    def test_strips_punctuation(self):
        assert cd.normalize_name('Fly.io') == 'fly'

    def test_strips_multiple_noise_words(self):
        assert cd.normalize_name('Acme Cloud AI Inc') == 'acme'

    def test_strips_the(self):
        assert cd.normalize_name('The Platform') == 'platform'

    def test_empty_string(self):
        assert cd.normalize_name('') == ''

    def test_only_noise_words_returns_empty(self):
        # "cloud ai labs" all stripped → empty
        assert cd.normalize_name('Cloud AI Labs') == ''

    def test_two_non_noise_words_space_joined(self):
        assert cd.normalize_name('Acme Storage') == 'acme storage'

    def test_namecheap(self):
        assert cd.normalize_name('Namecheap') == 'namecheap'


# ---------------------------------------------------------------------------
# check_clouds_json
# ---------------------------------------------------------------------------

class TestCheckCloudsJson:

    CLOUDS = [
        {
            "name": "Fly.io",
            "url": "https://fly.io",
            "description": "App hosting with global anycast networking.",
            "score": 3,
            "categories": ["PaaS & Application Hosting"],
        },
        {
            "name": "ZeroTier",
            "url": "https://www.zerotier.com",
            "description": "Virtual networking for IoT and enterprise.",
            "score": 3,
            "categories": ["Network & Connectivity Clouds"],
        },
        {
            "name": "Render",
            "url": "https://render.com",
            "description": "Unified cloud to build and run apps.",
            "score": 3,
            "categories": ["PaaS & Application Hosting"],
        },
    ]

    def test_exact_domain_match_returns_exact_domain_result(self):
        match_type, entry = cd.check_clouds_json('fly.io', 'SomeName', self.CLOUDS)
        assert match_type == 'exact_domain'
        assert entry['name'] == 'Fly.io'

    def test_exact_domain_match_ignores_www_in_stored_url(self):
        match_type, entry = cd.check_clouds_json('zerotier.com', 'SomeName', self.CLOUDS)
        assert match_type == 'exact_domain'
        assert entry['name'] == 'ZeroTier'

    def test_fuzzy_name_match_returns_fuzzy_name_result(self):
        # 'ZeroTier Labs' normalises to 'zerotier', matches 'ZeroTier' -> 'zerotier'
        match_type, entry = cd.check_clouds_json('newdomain.com', 'ZeroTier Labs', self.CLOUDS)
        assert match_type == 'fuzzy_name'
        assert entry['name'] == 'ZeroTier'

    def test_url_title_path_word_does_not_fuzzy_match(self):
        # Regression (#501): title '[Submission] https://www.fuseenergy.com/compute'
        # must not match 'Cudo Compute' just because of the '/compute' path.
        clouds = [{"name": "Cudo Compute", "url": "https://www.cudocompute.com/"}]
        name = cd.submission_name('[Submission] https://www.fuseenergy.com/compute', 'fuseenergy.com')
        assert name == 'fuseenergy'
        assert cd.check_clouds_json('fuseenergy.com', name, clouds) == (None, None)

    def test_submission_name_keeps_real_name(self):
        assert cd.submission_name('[Submission] Fly.io Platform', 'x.com') == 'Fly.io Platform'
        assert cd.submission_name('Fly.io Platform', 'x.com') == 'Fly.io Platform'

    def test_exact_domain_takes_priority_over_fuzzy_name(self):
        # Both domain and name match Fly.io — should return exact_domain
        match_type, entry = cd.check_clouds_json('fly.io', 'Fly.io Platform', self.CLOUDS)
        assert match_type == 'exact_domain'
        assert entry['name'] == 'Fly.io'

    def test_no_match_returns_none_tuple(self):
        result = cd.check_clouds_json('brandnew.io', 'Brand New Service', self.CLOUDS)
        assert result == (None, None)

    def test_empty_clouds_returns_none_tuple(self):
        result = cd.check_clouds_json('fly.io', 'Fly.io', [])
        assert result == (None, None)

    def test_fuzzy_match_contained_by(self):
        # submitted name 'Render' is contained in 'Render Cloud' — both normalise and one contains the other
        clouds = [{
            "name": "Render Cloud",
            "url": "https://render.com",
            "description": "...",
            "score": 3,
            "categories": [],
        }]
        match_type, entry = cd.check_clouds_json('other.io', 'Render', clouds)
        assert match_type == 'fuzzy_name'

    def test_substring_false_positive_namecheap_vs_heap(self):
        clouds = [{
            "name": "Heap",
            "url": "https://heap.io",
            "description": "Product analytics.",
            "score": 3,
            "categories": [],
        }]
        result = cd.check_clouds_json('namecheap.com', 'Namecheap', clouds)
        assert result == (None, None)

    def test_short_exact_name_match_below_token_length_gate(self):
        # 'Ory' normalises to 'ory' (3 chars) — below the >=4 token-overlap
        # gate, but an exact match after normalisation should still fire.
        clouds = [{
            "name": "Ory",
            "url": "https://www.ory.sh/",
            "description": "Open-source identity infrastructure.",
            "score": 3,
            "categories": [],
        }]
        match_type, entry = cd.check_clouds_json('ory.com', 'Ory', clouds)
        assert match_type == 'fuzzy_name'
        assert entry['name'] == 'Ory'

    def test_short_different_names_do_not_match(self):
        # Two distinct short names should not collide.
        clouds = [{
            "name": "Fly",
            "url": "https://fly.io",
            "description": "...",
            "score": 3,
            "categories": [],
        }]
        result = cd.check_clouds_json('other.io', 'Vex', clouds)
        assert result == (None, None)


# ---------------------------------------------------------------------------
# resolve_final_domain
# ---------------------------------------------------------------------------


class TestResolveFinalDomain:

    def _mock_response(self, final_url):
        mock = MagicMock()
        mock.url = final_url
        mock.close = MagicMock()
        return mock

    def test_no_redirect_returns_same_domain(self):
        with patch('requests.get', return_value=self._mock_response('https://ory.com/')):
            assert cd.resolve_final_domain('https://ory.com/') == 'ory.com'

    def test_redirect_returns_final_domain(self):
        with patch('requests.get', return_value=self._mock_response('https://www.ory.com/')):
            assert cd.resolve_final_domain('https://www.ory.sh/') == 'ory.com'

    def test_exception_returns_empty_string(self):
        with patch('requests.get', side_effect=Exception('connection error')):
            assert cd.resolve_final_domain('https://unreachable.example/') == ''

    def test_timeout_returns_empty_string(self):
        import requests as requests_module
        with patch('requests.get', side_effect=requests_module.exceptions.Timeout('timed out')):
            assert cd.resolve_final_domain('https://slow.example/') == ''


# ---------------------------------------------------------------------------
# check_clouds_json_with_redirects
# ---------------------------------------------------------------------------


class TestCheckCloudsJsonWithRedirects:

    ORY_CLOUDS = [{
        "name": "Different Name Entirely",
        "url": "https://www.ory.sh/",
        "description": "Open-source identity infrastructure.",
        "score": 3,
        "categories": [],
    }]

    def test_exact_domain_short_circuits_without_network(self):
        clouds = [{
            "name": "Fly.io",
            "url": "https://fly.io",
            "description": "...",
            "score": 3,
            "categories": [],
        }]
        with patch('requests.get') as mock_get:
            match_type, entry = cd.check_clouds_json_with_redirects(
                'fly.io', 'Fly.io', 'https://fly.io', clouds,
            )
        assert match_type == 'exact_domain'
        mock_get.assert_not_called()

    def test_fuzzy_name_upgraded_to_redirect_domain_when_final_domains_match(self):
        clouds = [{
            "name": "Ory",
            "url": "https://www.ory.sh/",
            "description": "...",
            "score": 3,
            "categories": [],
        }]

        def fake_get(url, **kwargs):
            resp = MagicMock()
            resp.close = MagicMock()
            # Both the submitted URL and the stored candidate URL resolve to ory.com
            resp.url = 'https://www.ory.com/'
            return resp

        with patch('requests.get', side_effect=fake_get):
            match_type, entry = cd.check_clouds_json_with_redirects(
                'ory.com', 'Ory', 'https://www.ory.com/', clouds,
            )
        assert match_type == 'redirect_domain'
        assert entry['name'] == 'Ory'

    def test_fuzzy_name_stays_fuzzy_when_redirect_check_fails(self):
        clouds = [{
            "name": "Ory",
            "url": "https://www.ory.sh/",
            "description": "...",
            "score": 3,
            "categories": [],
        }]
        with patch('requests.get', side_effect=Exception('network down')):
            match_type, entry = cd.check_clouds_json_with_redirects(
                'ory.com', 'Ory', 'https://www.ory.com/', clouds,
            )
        assert match_type == 'fuzzy_name'
        assert entry['name'] == 'Ory'

    def test_no_name_match_upgraded_via_submitted_url_redirect(self):
        # Submitted under a totally different name, but the URL redirects
        # to an already-listed entry's domain.
        def fake_get(url, **kwargs):
            resp = MagicMock()
            resp.close = MagicMock()
            resp.url = 'https://www.ory.sh/'
            return resp

        with patch('requests.get', side_effect=fake_get):
            match_type, entry = cd.check_clouds_json_with_redirects(
                'rebranded-name.com', 'Totally New Brand', 'https://rebranded-name.com', self.ORY_CLOUDS,
            )
        assert match_type == 'redirect_domain'
        assert entry['name'] == 'Different Name Entirely'

    def test_no_match_stays_none_when_redirect_resolution_fails(self):
        with patch('requests.get', side_effect=Exception('network down')):
            result = cd.check_clouds_json_with_redirects(
                'brandnew.io', 'Brand New Service', 'https://brandnew.io', self.ORY_CLOUDS,
            )
        assert result == (None, None)

    def test_no_match_stays_none_when_no_redirect_happens(self):
        def fake_get(url, **kwargs):
            resp = MagicMock()
            resp.close = MagicMock()
            resp.url = url  # no redirect
            return resp

        with patch('requests.get', side_effect=fake_get):
            result = cd.check_clouds_json_with_redirects(
                'brandnew.io', 'Brand New Service', 'https://brandnew.io', self.ORY_CLOUDS,
            )
        assert result == (None, None)


# ---------------------------------------------------------------------------
# find_duplicate / find_watchlist_match (DB-keyed evaluation job; no GitHub side effects)
# ---------------------------------------------------------------------------

class TestFindDuplicate:

    CLOUDS = [{'name': 'Fly.io', 'url': 'https://fly.io', 'description': 'App hosting.'}]

    def test_exact_domain_is_returned(self):
        with patch.object(cd, 'resolve_final_domain', return_value=''):
            kind, match = cd.find_duplicate('https://www.fly.io/docs', '', clouds=self.CLOUDS)
        assert kind == 'exact_domain'
        assert match['name'] == 'Fly.io'

    def test_redirect_domain_is_returned(self):
        with patch.object(cd, 'resolve_final_domain', return_value='fly.io'):
            kind, match = cd.find_duplicate('https://old-fly.example', '', clouds=self.CLOUDS)
        assert kind == 'redirect_domain'
        assert match['name'] == 'Fly.io'

    def test_no_match(self):
        with patch.object(cd, 'resolve_final_domain', return_value=''):
            assert cd.find_duplicate('https://brandnew.io', '', clouds=self.CLOUDS) == (None, None)

    def test_no_github_side_effects_left(self):
        for name in ('post_comment', 'add_label', 'close_issue', 'build_comment', 'main'):
            assert not hasattr(cd, name), name

    def test_watchlist_match_by_domain(self):
        wl = [{'name': 'Iren', 'url': 'https://www.iren.com/x', 'criteriaNeed': 'pricing'}]
        assert cd.find_watchlist_match('https://iren.com', watchlist=wl)['name'] == 'Iren'
        assert cd.find_watchlist_match('https://other.com', watchlist=wl) is None


# ---------------------------------------------------------------------------
# clouds / watchlist loaded from the database (fail-open when unavailable)
# ---------------------------------------------------------------------------

from lib.clouds_repo import CloudRow, insert_cloud  # noqa: E402
from lib.db import DbError, apply_migrations, connect  # noqa: E402
from lib.watchlist_repo import WatchlistRow, upsert_watchlist  # noqa: E402

_MIGRATIONS = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'db', 'migrations'))


class TestLoadFromDatabase:

    def _db(self, tmp_path):
        url = f'file:{tmp_path}/t.db'
        db = connect(url)
        apply_migrations(db, _MIGRATIONS)
        return url, db

    def _dup(self, env):
        with patch.dict(os.environ, env, clear=True):
            with patch.object(cd, 'resolve_final_domain', return_value=''):
                return cd.find_duplicate('https://fly.io', 'Fly.io')

    def test_find_duplicate_reads_db(self, tmp_path):
        url, db = self._db(tmp_path)
        insert_cloud(db, CloudRow(
            name='Fly.io', url='https://fly.io/', description='App hosting.',
            score=3, category='Infrastructure Clouds',
        ))
        kind, match = self._dup({'TURSO_DATABASE_URL': url})
        assert kind == 'exact_domain'
        assert match['name'] == 'Fly.io'

    def test_find_watchlist_match_reads_db(self, tmp_path):
        url, db = self._db(tmp_path)
        upsert_watchlist(db, WatchlistRow(
            name='Fly.io', url='https://fly.io', category='Infrastructure Clouds',
            date_added='2026-01-01', reason_not_qualifying='r', criteria_need='c',
            last_reviewed='2026-02-02',
        ))
        with patch.dict(os.environ, {'TURSO_DATABASE_URL': url}, clear=True):
            assert cd.find_watchlist_match('https://fly.io')['name'] == 'Fly.io'

    def test_db_error_fails_open_with_warning(self, tmp_path, caplog):
        with patch.object(cd, 'connect', side_effect=DbError('turso down')):
            result = self._dup({'TURSO_DATABASE_URL': 'libsql://x.turso.io'})
        assert result == (None, None)
        assert 'Could not read clouds from the database' in caplog.text

    def test_unset_database_url_fails_open_without_connecting(self, caplog):
        with patch.object(cd, 'connect', side_effect=AssertionError('must not connect')):
            result = self._dup({})
        assert result == (None, None)
        assert 'TURSO_DATABASE_URL is not set' in caplog.text

    def test_load_clouds_dict_shape(self, tmp_path):
        url, db = self._db(tmp_path)
        insert_cloud(db, CloudRow(
            name='Acme', url='https://acme.example/', description='Hosts.',
            score=2, category='Infrastructure Clouds', tags=('gpu',),
        ))
        with patch.dict(os.environ, {'TURSO_DATABASE_URL': url}, clear=True):
            [entry] = cd.load_clouds()
        assert entry['name'] == 'Acme'
        assert entry['url'] == 'https://acme.example/'
        assert entry['description'] == 'Hosts.'
        assert entry['score'] == 2
        assert entry['categories'] == ['Infrastructure Clouds']
        assert entry['tags'] == ['gpu']

    def test_load_watchlist_dict_shape(self, tmp_path):
        url, db = self._db(tmp_path)
        upsert_watchlist(db, WatchlistRow(
            name='Iren', url='https://iren.com', category='Infrastructure Clouds',
            date_added='2026-03-18', reason_not_qualifying='no pricing', criteria_need='pricing',
            last_reviewed='2026-06-22',
        ))
        with patch.dict(os.environ, {'TURSO_DATABASE_URL': url}, clear=True):
            [entry] = cd.load_watchlist()
        assert entry == {
            'name': 'Iren', 'url': 'https://iren.com', 'category': 'Infrastructure Clouds',
            'dateAdded': '2026-03-18', 'reasonNotQualifying': 'no pricing',
            'criteriaNeed': 'pricing', 'lastReviewed': '2026-06-22',
        }
