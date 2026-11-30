import socket

import pytest


@pytest.fixture(autouse=True)
def _public_dns(monkeypatch):
    """No test touches real DNS: every host resolves to a public address.
    SSRF tests override `socket.getaddrinfo` themselves."""

    def fake(host, port, *args, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 0))]

    monkeypatch.setattr(socket, "getaddrinfo", fake)
