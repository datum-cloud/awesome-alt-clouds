import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'scripts'))

from lib.profile_text import clean_profile_list, clean_profile_text  # noqa: E402

_FIXTURE = os.path.join(os.path.dirname(__file__), 'fixtures', 'intake', 'profile_text.json')
with open(_FIXTURE, encoding='utf-8') as f:
    CASES = json.load(f)['cases']


@pytest.mark.parametrize('case', CASES, ids=[repr(c['in']) for c in CASES])
def test_shared_fixture(case):
    assert clean_profile_text(case['in']) == case['out']


def test_none_and_lists():
    assert clean_profile_text(None) is None
    assert clean_profile_list(['<b>EU</b>', '<>', 3]) == ['bEU/b', '3']
    assert clean_profile_list(None) == []
