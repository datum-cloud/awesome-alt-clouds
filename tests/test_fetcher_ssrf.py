"""The fetcher refuses hosts that resolve to non-public addresses, on every hop."""

import os
import socket
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from lib import fetcher  # noqa: E402


def _resolve_to(monkeypatch, *addrs):
    def fake(host, port, *a, **k):
        out = []
        for addr in addrs:
            fam = socket.AF_INET6 if ":" in addr else socket.AF_INET
            sockaddr = (addr, port or 0, 0, 0) if fam == socket.AF_INET6 else (addr, port or 0)
            out.append((fam, socket.SOCK_STREAM, 6, "", sockaddr))
        return out

    monkeypatch.setattr(socket, "getaddrinfo", fake)


@pytest.mark.parametrize(
    "addrs",
    [
        ("10.0.0.5",),
        ("::1",),
        ("::ffff:10.0.0.5",),
        ("169.254.169.254",),
        ("127.0.0.1",),
        ("192.168.1.1",),
        ("172.16.0.1",),
        ("100.64.0.1",),
        ("0.0.0.0",),
        ("224.0.0.1",),
        ("fe80::1",),
        ("fc00::1",),
        ("ff02::1",),
        ("::",),
        ("93.184.216.34", "10.0.0.5"),  # one of two addresses is private -> refuse
    ],
)
def test_fetcher_rejects_private_resolved_ip(monkeypatch, addrs):
    _resolve_to(monkeypatch, *addrs)
    with pytest.raises(fetcher.UnsafeUrlError):
        fetcher.assert_public_url("https://example.com/")


def test_public_addresses_allowed(monkeypatch):
    _resolve_to(monkeypatch, "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946")
    fetcher.assert_public_url("https://example.com/")


def test_unresolvable_host_is_refused(monkeypatch):
    def boom(*a, **k):
        raise socket.gaierror("nope")

    monkeypatch.setattr(socket, "getaddrinfo", boom)
    with pytest.raises(fetcher.UnsafeUrlError):
        fetcher.assert_public_url("https://nope.invalid/")


@pytest.mark.parametrize("url", ["ftp://example.com/", "file:///etc/passwd", "https:///x", "javascript:1"])
def test_non_http_urls_are_refused(url):
    with pytest.raises(fetcher.UnsafeUrlError):
        fetcher.assert_public_url(url)


def test_private_url_never_reaches_any_network_stage(monkeypatch):
    """Jina Reader (third party) and direct fetch must not see a private URL."""
    _resolve_to(monkeypatch, "10.0.0.5")
    with patch("requests.get") as get:
        soup, final, method = fetcher.fetch_page_with_fallback("https://intranet.example/")
    assert (soup, final, method) == (None, None, None)
    get.assert_not_called()


def test_probe_and_fetch_page_refuse_private(monkeypatch):
    _resolve_to(monkeypatch, "169.254.169.254")
    with patch("requests.get") as get:
        assert fetcher.fetch_page("http://metadata.example/", retries=0) == (None, None)
        assert fetcher._probe_url("http://metadata.example/") == (None, None)
    get.assert_not_called()


def _resp(status, location=None, url="https://a.example/", text="x" * 300):
    r = MagicMock()
    r.status_code = status
    r.headers = {"Location": location} if location else {}
    r.url = url
    r.text = text
    r.raise_for_status = MagicMock()
    return r


def test_redirect_hop_to_private_is_refused(monkeypatch):
    def fake_dns(host, port, *a, **k):
        ip = "10.0.0.5" if host == "internal.example" else "93.184.216.34"
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0))]

    monkeypatch.setattr(socket, "getaddrinfo", fake_dns)
    calls = []

    def fake_get(url, **kw):
        calls.append(url)
        assert kw.get("allow_redirects") is False
        return _resp(302, "http://internal.example/admin", url=url)

    with patch("requests.get", side_effect=fake_get):
        with pytest.raises(fetcher.UnsafeUrlError):
            fetcher.safe_get("https://a.example/", timeout=5)
    assert calls == ["https://a.example/"]  # the private hop was never requested


def test_redirect_hop_cap(monkeypatch):
    def fake_get(url, **kw):
        return _resp(302, "https://a.example/next", url=url)

    with patch("requests.get", side_effect=fake_get):
        with pytest.raises(fetcher.UnsafeUrlError):
            fetcher.safe_get("https://a.example/", timeout=5, max_hops=3)


def test_safe_get_follows_public_redirect(monkeypatch):
    seq = [_resp(301, "/final", url="https://a.example/"), _resp(200, url="https://a.example/final")]
    with patch("requests.get", side_effect=seq) as get:
        resp = fetcher.safe_get("https://a.example/", timeout=5)
    assert resp.url == "https://a.example/final"
    assert get.call_args_list[1].args[0] == "https://a.example/final"


# --- the status-page probe in evaluate_submission (HEAD) -------------------------------------


def test_status_probe_refuses_private_host_and_never_requests(monkeypatch):
    import evaluate_submission as ev
    from bs4 import BeautifulSoup

    _resolve_to(monkeypatch, "169.254.169.254")
    with patch("requests.head") as head, patch("requests.get") as get:
        result = ev.check_production_indicators(BeautifulSoup("<html></html>", "html.parser"), "https://evil.example/")
    head.assert_not_called()
    get.assert_not_called()
    assert result['passed'] is False
    assert 'Status page found' not in str(result.get('evidence'))


def test_status_probe_refuses_redirect_to_private_hop(monkeypatch):
    import evaluate_submission as ev
    from bs4 import BeautifulSoup

    def fake_dns(host, port, *a, **k):
        ip = "169.254.169.254" if host == "metadata.internal" else "93.184.216.34"
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0))]

    monkeypatch.setattr(socket, "getaddrinfo", fake_dns)
    seen = []

    def fake_head(url, **kw):
        seen.append(url)
        assert kw.get("allow_redirects") is False
        return _resp(302, "http://metadata.internal/latest", url=url)

    with patch("requests.head", side_effect=fake_head):
        result = ev.check_production_indicators(BeautifulSoup("<html></html>", "html.parser"), "https://evil.example/")
    assert result['passed'] is False
    assert all("metadata.internal" not in u for u in seen)


def test_status_probe_public_url_still_works():
    import evaluate_submission as ev
    from bs4 import BeautifulSoup

    with patch("requests.head", return_value=_resp(200, url="https://status.evil.example/")):
        result = ev.check_production_indicators(BeautifulSoup("<html></html>", "html.parser"), "https://evil.example/")
    assert result['passed'] is True
    assert 'Status page found' in result['evidence']


def test_ip_classification_matches_the_shared_fixture():
    """Same cases as src/lib/intake/evaluate/safe-fetch.test.ts (isPublicIp)."""
    import ipaddress
    import json

    path = os.path.join(os.path.dirname(__file__), "fixtures", "intake", "ip_addresses.json")
    with open(path) as f:
        cases = json.load(f)["ips"]
    wrong = [
        c["ip"]
        for c in cases
        if fetcher._ip_is_public(ipaddress.ip_address(c["ip"])) is not c["public"]
    ]
    assert wrong == []
