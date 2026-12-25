"""Save Page Now: the public-address guard, link discovery and the capture loop (no network)."""

from __future__ import annotations

import datetime as dt
import io

import pytest
from warcio.archiveiterator import ArchiveIterator

from ia_foss_web import savepage
from ia_foss_web.savepage import Got, SaveError, capture, css_links, page_links, resolve_public

PUBLIC = "93.184.216.34"


def dns(table: dict[str, list[str]]):
    def resolver(host: str, _port: int) -> list[str]:
        if host not in table:
            raise OSError("no such host")
        return table[host]

    return resolver


@pytest.mark.parametrize(
    "url",
    [
        "ftp://example.com/",
        "file:///etc/passwd",
        "gopher://example.com/",
        "http://user:pw@example.com/",
        "http://127.0.0.1/",
        "http://127.1/",
        "http://localhost/",
        "http://10.0.0.5/",
        "http://192.168.1.1/",
        "http://172.16.0.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/",
        "http://0.0.0.0/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[fe80::1]/",
        "http://[fd00::1]/",
        "http://[64:ff9b::7f00:1]/",
        "http://[2002:7f00:1::1]/",
        "http://example.com:22/",
        "http://example.com:8080/",
        "http://2130706433/",
        "http://internal.test/",
        "http://mixed.test/",
        "http://exa mple.com/",
        "",
        "http:///nohost",
    ],
)
def test_refuses_anything_not_public_http(url) -> None:
    table = {
        "localhost": ["127.0.0.1"],
        "internal.test": ["10.1.2.3"],
        "mixed.test": [PUBLIC, "192.168.0.9"],  # one private answer poisons the name
        "127.1": ["127.0.0.1"],
        "2130706433": ["127.0.0.1"],
    }
    with pytest.raises(SaveError):
        resolve_public(url, dns(table))


def test_resolves_to_the_checked_address() -> None:
    r = resolve_public("HTTPS://Example.COM:443/a?b=1#frag", dns({"example.com": [PUBLIC]}))
    assert (r.scheme, r.host, r.port, r.ip, r.target) == ("https", "example.com", 443, PUBLIC, "/a?b=1")
    assert r.url == "https://example.com/a?b=1"
    assert resolve_public("http://example.com", dns({"example.com": [PUBLIC]})).url == "http://example.com/"


def test_page_and_css_links() -> None:
    html = """<html><head><base href="/sub/"><link rel="stylesheet" href="a.css">
      <link rel="canonical" href="/nope"><script src="//cdn.example/x.js"></script>
      <script>var u = "url(" + l.href + ")"; x.style.background = 'url(l.origin)';</script></head>
      <body background="bg.gif"><img src="i.png" srcset="i2.png 2x, i3.png 3x"><a href="/page2">x</a>
      <img src="data:image/png;base64,AAAA"><div style="background:url('s.png')"></div></body></html>"""
    assert page_links(html, "https://e.com/dir/p.html") == [
        "https://e.com/sub/a.css",
        "https://cdn.example/x.js",
        "https://e.com/sub/bg.gif",
        "https://e.com/sub/i.png",
        "https://e.com/sub/i2.png",
        "https://e.com/sub/i3.png",
        "https://e.com/sub/s.png",
    ]
    assert css_links("@import 'b.css'; a{background:url(../f.woff)}", "https://e.com/c/a.css") == [
        "https://e.com/c/b.css",
        "https://e.com/f.woff",
    ]


def _site():
    html = b'<link rel="stylesheet" href="/a.css"><img src="/i.png"><img src="http://evil.test/x.png">'
    return {
        "http://e.com/": Got(301, [("Location", "https://e.com/")], b""),
        "https://e.com/": Got(200, [("Content-Type", "text/html; charset=utf-8")], html),
        "https://e.com/a.css": Got(200, [("Content-Type", "text/css")], b"a{background:url(f.woff)}"),
        "https://e.com/i.png": Got(200, [("Content-Type", "image/png")], b"PNG"),
        "https://e.com/f.woff": Got(200, [("Content-Type", "font/woff")], b"WOFF"),
    }


def _run(site, url="http://e.com/", **kw):
    asked = []

    def fetch(target, _timeout):
        asked.append((target.url, target.ip))
        return site[target.url]

    out = io.BytesIO()
    table = {"e.com": [PUBLIC], "evil.test": ["10.0.0.1"]}
    t = iter(range(10_000))
    result = capture(
        url, out, fetch=fetch, resolver=dns(table),
        now=lambda: dt.datetime(2026, 11, 16, 12, 0, next(t) % 60, tzinfo=dt.UTC), **kw,
    )
    out.seek(0)
    records = [
        (r.rec_headers["WARC-Target-URI"], r.http_headers.get_statuscode())
        for r in ArchiveIterator(out)
    ]
    return result, records, asked


def test_capture_follows_redirects_and_saves_what_the_page_uses() -> None:
    result, records, asked = _run(_site())
    assert records == [
        ("http://e.com/", "301"),
        ("https://e.com/", "200"),
        ("https://e.com/a.css", "200"),
        ("https://e.com/i.png", "200"),
        ("https://e.com/f.woff", "200"),
    ]
    assert (result.url, result.final_url, result.status) == ("http://e.com/", "https://e.com/", 200)
    assert (result.resources, result.failed) == (3, 1)  # the private-network image was refused
    assert result.timestamp == "20261116120000"
    # Nothing was ever requested from the private address, and every request used the checked IP.
    assert all(ip == PUBLIC for _u, ip in asked)
    assert not any("evil.test" in u for u, _ip in asked)


def test_a_redirect_into_a_private_network_is_refused() -> None:
    site = {"http://e.com/": Got(302, [("Location", "http://169.254.169.254/latest/")], b"")}
    with pytest.raises(SaveError):
        _run(site)


def test_error_pages_are_saved_only_when_asked() -> None:
    site = {"http://e.com/": Got(404, [("Content-Type", "text/html")], b"gone")}
    result, records, _ = _run(site)
    assert result.status == 404 and records == [("http://e.com/", "404")]
    with pytest.raises(SaveError):
        _run(site, save_errors=False)


def test_resource_and_size_limits(monkeypatch) -> None:
    monkeypatch.setattr(savepage, "MAX_RESOURCES", 2)
    html = b"".join(b'<img src="/%d.png">' % i for i in range(6))
    site = {"http://e.com/": Got(200, [("Content-Type", "text/html")], html)}
    site.update({f"http://e.com/{i}.png": Got(200, [], b"x") for i in range(6)})
    result, records, _ = _run(site)
    assert result.resources == 2 and len(records) == 3 and result.notes

    monkeypatch.setattr(savepage, "MAX_TOTAL_BYTES", 10)
    with pytest.raises(SaveError):
        _run({"http://e.com/": Got(200, [], b"x" * 11)})


def test_a_compression_bomb_is_never_inflated_past_the_limit(monkeypatch) -> None:
    import gzip

    monkeypatch.setattr(savepage, "MAX_TEXT_BYTES", 1000)
    bomb = gzip.compress(b"a" * 5_000_000)
    got = Got(200, [("Content-Encoding", "gzip"), ("Content-Type", "text/html")], bomb)
    assert len(got.text()) == 1000


def test_slow_name_lookups_time_out(monkeypatch) -> None:
    import time as _time

    monkeypatch.setattr(savepage, "DNS_SECONDS", 0.05)
    monkeypatch.setattr(savepage.socket, "getaddrinfo", lambda *a, **k: _time.sleep(0.5))
    with pytest.raises(SaveError):
        resolve_public("http://slow.example/")


def test_saves_are_paced_per_address_and_per_site(monkeypatch) -> None:
    monkeypatch.setattr(savepage, "_last_url", {})
    monkeypatch.setattr(savepage, "_host_times", {})
    savepage.check_pace("https://pace.example/a", now=1000.0)
    with pytest.raises(savepage.SaveError) as again:
        savepage.check_pace("https://PACE.example/a", now=1030.0)
    assert again.value.status == 429
    savepage.check_pace("https://pace.example/a", now=1061.0)  # a minute later is fine
    for i in range(savepage.HOST_SAVES - 2):
        savepage.check_pace(f"https://pace.example/p{i}", now=1062.0 + i)
    with pytest.raises(savepage.SaveError):
        savepage.check_pace("https://pace.example/one-too-many", now=1100.0)
    with pytest.raises(savepage.SaveError):
        savepage.check_pace("https://pace.example./trailing-dot", now=1100.0)  # same site
    savepage.check_pace("https://other.example/", now=1100.0)  # another site is unaffected
    savepage.check_pace("https://pace.example/later", now=1062.0 + savepage.HOST_WINDOW + 60)


def test_a_temporary_lookup_failure_is_retried_once(monkeypatch):
    import socket

    calls = []

    def flaky(host, port, **_kw):
        calls.append(host)
        if len(calls) == 1:
            raise socket.gaierror(socket.EAI_AGAIN, "try again")
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    monkeypatch.setattr(socket, "getaddrinfo", flaky)
    assert savepage._system_resolver("retry.example", 443) == ["93.184.216.34"]
    assert len(calls) == 2

    def missing(host, port, **_kw):
        calls.append(host)
        raise socket.gaierror(socket.EAI_NONAME, "no such name")

    monkeypatch.setattr(socket, "getaddrinfo", missing)
    with pytest.raises(OSError):
        savepage._system_resolver("gone.example", 443)
    assert len(calls) == 3  # a definite "no such name" is not retried
