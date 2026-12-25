"""Backfill from the Wayback Machine — pure tests (no network: the fetcher is a fake)."""

from __future__ import annotations

import io
import json

import pytest
from warcio.archiveiterator import ArchiveIterator

from ia_foss_web.backfill import (
    Fetched,
    _retry_after,
    estimate,
    normalize_site,
    original_headers,
    parse_cdx,
    parse_target,
    read_journal,
    salvage_warc,
    write_warc,
)

CDX = """\
com,example)/ 20050101000000 http://www.example.com:80/ text/html 200 DWJRM6ZEA6RJRFIJOH5XNX3U7IE5XWSV 500
com,example)/ 20060101000000 http://www.example.com/ text/html 200 DWJRM6ZEA6RJRFIJOH5XNX3U7IE5XWSV 500
com,example)/old 20050101000001 http://example.com/old text/html 301 3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ 200
com,example)/gone 20050101000002 http://example.com/gone text/html 200 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 100
<html>garbage line
"""


@pytest.mark.parametrize(
    ("raw", "want"),
    [
        ("Example.com", "example.com"),
        ("http://www.example.com/path?q=1", "example.com"),
        ("sub.example.co.uk:8080", "sub.example.co.uk"),
    ],
)
def test_normalize_site(raw, want) -> None:
    assert normalize_site(raw) == want


@pytest.mark.parametrize("raw", ["", "localhost", "127.0.0.1", "ex ample.com", "a..com", "-a.com"])
def test_normalize_site_rejects(raw) -> None:
    with pytest.raises(ValueError):
        normalize_site(raw)


def test_parse_and_estimate() -> None:
    rows = parse_cdx(CDX)
    assert len(rows) == 4
    est = estimate(rows)
    assert (est.captures, est.urls, est.to_fetch) == (4, 3, 3)
    assert est.advertised_bytes == 800
    assert (est.first, est.last) == ("20050101000000", "20060101000000")


def test_original_headers_rebuilt_and_reframed() -> None:
    f = Fetched(
        200,
        [
            ("x-archive-orig-Server", "Apache"),
            ("x-archive-orig-Transfer-Encoding", "chunked"),
            ("x-archive-orig-Content-Length", "999"),
            ("x-archive-orig-Location", "http://example.com/new"),
            ("Content-Type", "text/html"),
            ("Set-Cookie", "wayback=1"),
        ],
        b"hello",
    )
    assert original_headers(f) == [
        ("Server", "Apache"),
        ("Location", "http://example.com/new"),
        ("Content-Type", "text/html"),
        ("Content-Length", "5"),
    ]


def test_write_warc_dedups_repeats_and_keeps_every_capture() -> None:
    calls = []

    def fetch(row):
        calls.append(row.timestamp)
        if row.original.endswith("/gone"):
            return None
        if row.original.endswith("/old"):
            return Fetched(301, [("x-archive-orig-Location", "http://example.com/")], b"")
        return Fetched(200, [("x-archive-orig-Content-Type", "text/html")], b"hello")

    out = io.BytesIO()
    stats = write_warc(parse_cdx(CDX), fetch, out)
    assert (stats.responses, stats.revisits, stats.failed) == (2, 1, 1)
    assert stats.digest_mismatches == 1  # b"hello" is not the advertised digest of "/"
    assert len(calls) == 3  # the repeat of "/" was not fetched again

    out.seek(0)
    recs = [
        (
            r.rec_type,
            r.rec_headers.get_header("WARC-Target-URI"),
            r.rec_headers.get_header("WARC-Date"),
            r.http_headers.get_statuscode(),
        )
        for r in ArchiveIterator(out)
    ]
    assert recs == [
        ("response", "http://www.example.com:80/", "2005-01-01T00:00:00Z", "200"),
        ("revisit", "http://www.example.com/", "2006-01-01T00:00:00Z", "200"),
        ("response", "http://example.com/old", "2005-01-01T00:00:01Z", "301"),
    ]


def test_a_repeat_is_written_with_the_type_of_what_it_repeats() -> None:
    """Replay answers a repeat with the repeat's own headers; without a type a browser refuses
    the style sheet or script."""
    def fetch(row):
        return Fetched(200, [("x-archive-orig-Content-Type", "text/css; charset=utf-8")], b"hello")

    out = io.BytesIO()
    write_warc(parse_cdx(CDX), fetch, out)
    out.seek(0)
    types = {
        r.rec_type: r.http_headers.get_header("Content-Type")
        for r in ArchiveIterator(out)
        if r.rec_headers.get_header("WARC-Target-URI").rstrip("/").endswith("example.com")
        or r.rec_headers.get_header("WARC-Target-URI").endswith(":80/")
    }
    assert types["revisit"] == "text/css; charset=utf-8"


def test_the_encoding_the_wayback_sends_the_bytes_with_is_kept() -> None:
    """The Wayback hands out compressed bytes as they were sent and names the encoding in its own
    header, not an x-archive-orig-* one; without it the page replays as gzip gibberish."""
    f = Fetched(
        200,
        [("Content-Type", "text/html"), ("Content-Encoding", "gzip"),
         ("x-archive-orig-Content-Length", "1378")],
        b"\x1f\x8bzz",
    )
    assert original_headers(f) == [
        ("Content-Type", "text/html"), ("Content-Encoding", "gzip"), ("Content-Length", "4"),
    ]


def test_a_redirect_handed_out_as_a_redirect_keeps_where_it_led() -> None:
    there = "https://web.archive.org/web/20230215191142id_/https://x.org/login"
    f = Fetched(302, [("Location", there), ("x-archive-src", "a.warc.gz")], b"<p>moved</p>")
    assert ("Location", "https://x.org/login") in original_headers(f)
    # a page's own Location (x-archive-orig-*) wins; a 200 never takes the Wayback's
    f = Fetched(302, [("Location", there), ("x-archive-orig-Location", "/own")], b"")
    assert [v for n, v in original_headers(f) if n == "Location"] == ["/own"]
    assert not any(n == "Location" for n, _ in original_headers(Fetched(200, [("Location", there)], b"")))


def test_a_repeat_carries_the_headers_that_describe_its_bytes() -> None:
    def fetch(row):
        return Fetched(200, [("Content-Type", "text/html"), ("Content-Encoding", "gzip")], b"\x1f\x8b")

    out = io.BytesIO()
    write_warc(parse_cdx(CDX), fetch, out)
    out.seek(0)
    revisit = next(r for r in ArchiveIterator(out) if r.rec_type == "revisit")
    assert revisit.http_headers.get_header("Content-Encoding") == "gzip"
    assert revisit.http_headers.get_header("Content-Type") == "text/html"
    assert revisit.http_headers.get_header("Content-Length") is None


def test_a_repeat_after_a_restart_still_carries_the_encoding(tmp_path) -> None:
    def fetch(row):
        return Fetched(200, [("Content-Type", "text/html"), ("Content-Encoding", "gzip")], b"\x1f\x8b")

    rows = parse_cdx(CDX)
    warc, journal, _ = _write_partial(tmp_path, rows[:1], fetch)
    kept = salvage_warc(warc, journal)
    _write_partial(tmp_path, rows, fetch, kept=kept)
    with open(warc, "rb") as fh:
        revisit = next(r for r in ArchiveIterator(fh) if r.rec_type == "revisit")
        assert revisit.http_headers.get_header("Content-Encoding") == "gzip"


def test_every_redirect_is_fetched_with_its_own_location() -> None:
    """Every redirect has the same (empty) body, so the same digest; where it led is in its
    headers. Written as a repeat it lost Location and replayed as a blank page."""
    cdx = """\
test,example)/kv 20180505043217 http://example.test/kv text/html 301 3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ 2
test,example)/kv 20180609142119 http://example.test/kv text/html 301 3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ 2
test,example)/kv 20180609142119 http://example.test/kv/ text/html 200 TPWSP5CPC4B22BDJDU234GUSOBZAAZG3 1
"""
    calls = []

    def fetch(row):
        calls.append(row.timestamp)
        if row.statuscode == "301":
            to = f"http://example.test/kv/?at={row.timestamp}"
            return Fetched(301, [("x-archive-orig-Location", to)], b"")
        return Fetched(200, [("Content-Type", "text/html")], b"page")

    out = io.BytesIO()
    stats = write_warc(parse_cdx(cdx), fetch, out)
    assert (stats.responses, stats.revisits) == (3, 0)
    assert len(calls) == 3
    out.seek(0)
    where = [r.http_headers.get_header("Location") for r in ArchiveIterator(out)]
    assert where == [
        "http://example.test/kv/?at=20180505043217",
        "http://example.test/kv/?at=20180609142119",
        None,
    ]


def test_retry_after_is_bounded() -> None:
    assert _retry_after("30", 5) == 30
    assert _retry_after("99999", 5) == 600
    assert _retry_after("soon", 5) == 5
    assert _retry_after(None, 7) == 7


def test_schemeless_host_port_query_keys_like_the_full_url() -> None:
    from surt import surt

    from ia_foss_web.cdx import _surt_target

    assert _surt_target("www.example.com:80/a") == surt("http://www.example.com:80/a")
    assert _surt_target("www.example.com:80") == surt("http://www.example.com/")
    assert _surt_target("example.com/a") == surt("example.com/a")
    assert _surt_target("http://example.com:8080/") == surt("http://example.com:8080/")


@pytest.mark.parametrize(
    ("raw", "want"),
    [
        ("example.com", ("example.com", "domain", "example.com")),
        ("*.example.com", ("example.com", "domain", "example.com")),
        ("https://www.Example.com/", ("example.com", "domain", "example.com")),
        ("example.com/*", ("example.com", "domain", "example.com")),
        ("example.com/a/p.html?x=1", ("example.com/a/p.html?x=1", "exact", "example.com/a/p.html?x=1")),
        ("http://example.com:80/dir/*", ("example.com/dir/", "prefix", "example.com/dir/*")),
    ],
)
def test_parse_target_follows_archive_org_address_forms(raw, want) -> None:
    t = parse_target(raw)
    assert (t.url, t.match_type, t.label) == want


@pytest.mark.parametrize("raw", ["", "localhost/x", "127.0.0.1/admin", "example.com/a b", "exa mple.com"])
def test_parse_target_rejects(raw) -> None:
    with pytest.raises(ValueError):
        parse_target(raw)


def test_target_slug_is_a_safe_file_name() -> None:
    assert parse_target("example.com/a/../b?x=1&y=/etc/*").slug == "example.com_a_.._b_x_1_y_etc"
    assert "/" not in parse_target("example.com/a/b").slug


def test_a_short_body_is_kept_only_when_it_matches_the_index_digest() -> None:
    """The Wayback Machine replays the original Content-Length even when the stored body is shorter."""
    import base64
    import hashlib

    from ia_foss_web.backfill import CdxRow, Fetched

    body = b"\r\n\r\n"
    good = base64.b32encode(hashlib.sha1(body).digest()).decode()  # noqa: S324
    rows = [
        CdxRow("org,x)/a", "20070717115417", "http://x.org/a", "text/html", "302", good, 227),
        CdxRow("org,x)/b", "20070717115418", "http://x.org/b", "text/html", "200", "B" * 32, 900),
    ]
    out = io.BytesIO()
    stats = write_warc(rows, lambda _r: Fetched(302, [], body, truncated=True), out)
    assert (stats.responses, stats.failed) == (1, 1)
    assert "cut short" in stats.problems[0]


def test_client_returns_what_arrived_when_playback_ends_early() -> None:
    import httpx

    from ia_foss_web.backfill import CdxRow, WaybackClient

    class Short(httpx.SyncByteStream):
        def __iter__(self):
            yield b"\r\n\r\n"
            raise httpx.RemoteProtocolError("peer closed connection")

    def handler(request: httpx.Request) -> httpx.Response:
        headers = {"x-archive-src": "a.arc.gz", "content-length": "204"}
        return httpx.Response(302, headers=headers, stream=Short())

    client = WaybackClient(delay=0, sleep=lambda _s: None)
    client._http = httpx.Client(base_url="https://web.archive.org", transport=httpx.MockTransport(handler))
    got = client.fetch(CdxRow("k", "20070717115417", "http://x.org/a", "text/html", "302", "-", 1))
    assert got is not None and got.truncated and got.body == b"\r\n\r\n"


def test_captures_without_a_digest_are_never_treated_as_repeats() -> None:
    from ia_foss_web.backfill import CdxRow, Fetched, estimate

    rows = [
        CdxRow("org,x)/a", "20070101000000", "http://x.org/a", "text/html", "200", "-", 10),
        CdxRow("org,x)/a", "20080101000000", "http://x.org/a", "text/html", "200", "-", 10),
    ]
    bodies = iter([b"first", b"second"])
    stats = write_warc(rows, lambda _r: Fetched(200, [], next(bodies)), io.BytesIO())
    assert (stats.responses, stats.revisits) == (2, 0)
    assert estimate(rows).to_fetch == 2


def _client(handler, **kw):
    import httpx

    from ia_foss_web.backfill import WaybackClient

    waits: list[float] = []
    client = WaybackClient(delay=0, sleep=lambda _s: None, **kw)
    client.pause = waits.append
    client._http = httpx.Client(
        base_url="https://web.archive.org", transport=httpx.MockTransport(handler)
    )
    return client, waits


def test_a_rate_limit_slows_the_client_down_without_giving_a_capture_up() -> None:
    """Many more "slow down" answers than a capture has attempts: it is still fetched."""
    import httpx

    from ia_foss_web.backfill import CdxRow

    answers = iter([429] * 6)

    def handler(request: httpx.Request) -> httpx.Response:
        if next(answers, None):
            return httpx.Response(429, headers={"retry-after": "5"})
        return httpx.Response(200, headers={"x-archive-src": "a.warc.gz"}, stream=httpx.ByteStream(b"page"))

    client, waits = _client(handler, retries=2)
    row = CdxRow("org,x)/a", "20070717115417", "http://x.org/a", "text/html", "200", "-", 1)
    assert client.fetch(row).body == b"page"
    assert waits == [5, 10, 20, 40, 80, 160]  # as long as asked, doubling while it lasts
    assert client.delay > 0  # and the gap between requests has widened
    slowed = client.delay
    client.fetch(row)
    assert client.delay < slowed  # it narrows again once captures get through


def test_a_capture_filed_under_a_tidied_address_is_followed_to_the_same_moment() -> None:
    import httpx

    from ia_foss_web.backfill import CdxRow, Unfetchable

    asked: list[str] = []

    def moved(to: str) -> httpx.Response:
        where = {"location": f"https://web.archive.org/web/{to}"}
        return httpx.Response(302, headers=where, stream=httpx.ByteStream(b""))

    def handler(request: httpx.Request) -> httpx.Response:
        asked.append(request.url.path)
        if request.url.path == "/web/20141219074801id_/http://x.org":
            # same moment, a trailing slash added: the same capture
            return moved("20141219074801id_/http://x.org/")
        if request.url.path == "/web/20141219074801id_/http://x.org/":
            src = {"x-archive-src": "a.warc.gz"}
            return httpx.Response(200, headers=src, stream=httpx.ByteStream(b"home"))
        # another moment: a different capture, never taken in this one's place
        return moved("20150101000000id_/http://x.org/b")

    client, _ = _client(handler)
    home = CdxRow("org,x)/", "20141219074801", "http://x.org", "text/html", "200", "-", 1)
    assert client.fetch(home).body == b"home"
    assert asked == ["/web/20141219074801id_/http://x.org", "/web/20141219074801id_/http://x.org/"]
    with pytest.raises(Unfetchable):
        client.fetch(CdxRow("org,x)/b", "20141219074802", "http://x.org/b", "text/html", "200", "-", 1))


def test_a_capture_that_was_a_redirect_is_kept_as_that_redirect() -> None:
    import httpx

    from ia_foss_web.backfill import CdxRow, Unfetchable

    def handler(request: httpx.Request) -> httpx.Response:
        # the Wayback sends the reader on to a capture of where the old address led
        where = {"location": "https://web.archive.org/web/20170430001832id_/https://x.org/a.html"}
        return httpx.Response(302, headers=where, stream=httpx.ByteStream(b""))

    client, _ = _client(handler)
    row = ("org,x)/a.html", "20170430001831", "http://x.org/a.html", "text/html")
    was = client.fetch(CdxRow(*row, "301", "-", 1))
    assert (was.status, was.body) == (301, b"")
    assert original_headers(was) == [("Location", "https://x.org/a.html"), ("Content-Length", "0")]
    # a page (status 200) answered the same way is a different capture: still not taken
    with pytest.raises(Unfetchable):
        client.fetch(CdxRow(*row, "200", "-", 1))


def test_a_rate_limit_that_never_lifts_ends_with_every_capture_accounted_for() -> None:
    import httpx

    from ia_foss_web.backfill import CdxRow, RateLimited

    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        if request.url.path.endswith("/first"):
            return httpx.Response(
                200, headers={"x-archive-src": "a.warc.gz"}, stream=httpx.ByteStream(b"one")
            )
        return httpx.Response(503, headers={"retry-after": "60"})

    client, waits = _client(handler, patience=300.0)
    rows = [
        CdxRow("org,x)/first", "20070101000000", "http://x.org/first", "text/html", "200", "-", 1),
        CdxRow("org,x)/first", "20080101000000", "http://x.org/first", "text/html", "200", "A" * 32, 1),
        CdxRow("org,x)/second", "20070101000000", "http://x.org/second", "text/html", "200", "-", 1),
        CdxRow("org,x)/third", "20070101000000", "http://x.org/third", "text/html", "200", "-", 1),
    ]
    with pytest.raises(RateLimited):
        client.fetch(rows[2])
    assert waits == [60, 120]  # the next wait (240 s) would pass five minutes of patience
    calls.clear()

    client, _ = _client(handler, patience=300.0)
    stats = write_warc(rows, client.fetch, io.BytesIO())
    assert stats.rate_limited and (stats.responses, stats.failed) == (2, 2)
    assert [(m["url"], m["why"]) for m in stats.missing] == [
        ("http://x.org/second", "web.archive.org kept asking to slow down"),
        ("http://x.org/third", "web.archive.org kept asking to slow down"),
    ]
    # After giving up nothing more is asked for: "/third" was never requested.
    assert not any(c.endswith("/third") for c in calls)


def test_each_capture_not_fetched_carries_its_reason() -> None:
    import httpx

    from ia_foss_web.backfill import CdxRow

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/moved"):
            return httpx.Response(
                302, headers={"location": "/web/2009/http://x.org/moved"}, stream=httpx.ByteStream(b"")
            )
        return httpx.Response(200, headers={"x-archive-src": "a.warc.gz"}, stream=httpx.ByteStream(b"ok"))

    client, _ = _client(handler)
    rows = [
        CdxRow("org,x)/moved", "20070101000000", "http://x.org/moved", "text/html", "200", "-", 1),
        CdxRow("org,x)/ok", "20070101000000", "http://x.org/ok", "text/html", "200", "-", 1),
    ]
    stats = write_warc(rows, client.fetch, io.BytesIO())
    assert (stats.responses, stats.failed, stats.rate_limited) == (1, 1, False)
    assert stats.missing == [
        {
            "url": "http://x.org/moved",
            "timestamp": "20070101000000",
            "why": "web.archive.org does not hand out this capture",
        }
    ]


# --- carrying on after a restart: the partial file and its journal ---------------------------------


def _hello(row):
    if row.original.endswith("/gone"):
        return None
    return Fetched(200, [("x-archive-orig-Content-Type", "text/html")], b"hello " + row.original.encode())


def _write_partial(tmp_path, rows, fetch=_hello, kept=None):
    warc, journal = tmp_path / "x.warc.gz.job-partial", tmp_path / "x.warc.gz.job-partial.journal"
    with open(warc, "ab") as fh, open(journal, "a", encoding="utf-8") as jh:
        def wrote(entry):
            jh.write(json.dumps(entry) + "\n")
            jh.flush()

        stats = write_warc(rows, fetch, fh, kept=kept, wrote=wrote)
    return warc, journal, stats


def _records(path):
    with open(path, "rb") as fh:
        return [
            (r.rec_type, r.rec_headers.get_header("WARC-Target-URI"), r.rec_headers.get_header("WARC-Date"))
            for r in ArchiveIterator(fh, check_digests="raise")
        ]


def test_an_intact_partial_file_is_kept_whole(tmp_path) -> None:
    warc, journal, _ = _write_partial(tmp_path, parse_cdx(CDX))
    size = warc.stat().st_size
    kept = salvage_warc(warc, journal)
    assert [e["t"] for e in kept] == ["response", "revisit", "response"]
    assert warc.stat().st_size == size and kept[-1]["end"] == size
    assert len(_records(warc)) == 3


def test_a_record_cut_off_mid_write_is_removed_and_the_rest_kept(tmp_path) -> None:
    warc, journal, _ = _write_partial(tmp_path, parse_cdx(CDX))
    ends = [e["end"] for e in read_journal(journal)]
    whole = warc.read_bytes()
    # the last record only half written (as when the engine is killed), then some more bytes
    warc.write_bytes(whole[: ends[1] + (ends[2] - ends[1]) // 2])
    kept = salvage_warc(warc, journal)
    assert [e["t"] for e in kept] == ["response", "revisit"]
    assert warc.stat().st_size == ends[1]
    assert len(read_journal(journal)) == 2
    assert [r[0] for r in _records(warc)] == ["response", "revisit"]  # reads back clean


def test_a_damaged_record_takes_everything_after_it_along(tmp_path) -> None:
    warc, journal, _ = _write_partial(tmp_path, parse_cdx(CDX))
    ends = [e["end"] for e in read_journal(journal)]
    raw = bytearray(warc.read_bytes())
    raw[ends[0] + 30] ^= 0xFF  # inside the second record
    warc.write_bytes(bytes(raw))
    kept = salvage_warc(warc, journal)
    assert [e["t"] for e in kept] == ["response"]
    assert warc.stat().st_size == ends[0]


def test_a_record_the_journal_does_not_know_is_cut_and_a_lone_journal_line_is_dropped(tmp_path) -> None:
    warc, journal, _ = _write_partial(tmp_path, parse_cdx(CDX))
    lines = journal.read_text().splitlines(keepends=True)
    ends = [e["end"] for e in read_journal(journal)]
    journal.write_text("".join(lines[:2]) + lines[2][:20])  # the third line never got finished
    assert len(salvage_warc(warc, journal)) == 2
    assert warc.stat().st_size == ends[1]
    # and the other way round: the journal is ahead of the file
    journal.write_text("".join(lines))
    assert len(salvage_warc(warc, journal)) == 2
    # no journal at all: nothing can be told apart, so nothing is kept
    journal.unlink()
    assert salvage_warc(warc, journal) == []
    assert warc.stat().st_size == 0


def test_a_file_that_does_not_match_its_journal_is_not_trusted(tmp_path) -> None:
    warc, journal, _ = _write_partial(tmp_path, parse_cdx(CDX))
    entries = read_journal(journal)
    entries[0]["u"] = "http://elsewhere.example/"
    journal.write_text("".join(json.dumps(e) + "\n" for e in entries))
    assert salvage_warc(warc, journal) is None
    warc.write_bytes(b"not gzip at all")
    assert salvage_warc(warc, journal) == []  # cut to nothing: a clean start


def test_carrying_on_fetches_only_what_is_not_in_the_file(tmp_path) -> None:
    rows = parse_cdx(CDX)
    calls: list[str] = []

    class Killed(BaseException):
        pass

    def fetch_then_die(row):
        calls.append(row.original)
        if row.original.endswith("/old"):
            raise Killed
        return _hello(row)

    with pytest.raises(Killed):
        _write_partial(tmp_path, rows, fetch=fetch_then_die)
    warc, journal = tmp_path / "x.warc.gz.job-partial", tmp_path / "x.warc.gz.job-partial.journal"
    with open(warc, "ab") as fh:
        fh.write(b"\x1f\x8b\x08\x00half a record")
    kept = salvage_warc(warc, journal)
    assert [e["t"] for e in kept] == ["response", "revisit"]

    calls.clear()

    def fetch(row):
        calls.append(row.original)
        return _hello(row)

    _, _, stats = _write_partial(tmp_path, rows, fetch=fetch, kept=kept)
    assert calls == ["http://example.com/gone", "http://example.com/old"]  # not "/" again
    assert (stats.responses, stats.revisits, stats.failed) == (2, 1, 1)
    assert [r[0:2] for r in _records(warc)] == [
        ("response", "http://www.example.com:80/"),
        ("revisit", "http://www.example.com/"),
        ("response", "http://example.com/old"),
    ]
    assert len(salvage_warc(warc, journal)) == 3


def test_a_repeat_found_after_carrying_on_points_at_the_kept_response(tmp_path) -> None:
    rows = parse_cdx(CDX)
    first, repeat = rows[0], rows[1]
    warc, journal, _ = _write_partial(tmp_path, [first])
    kept = salvage_warc(warc, journal)
    calls: list[str] = []

    def fetch(row):
        calls.append(row.original)
        return _hello(row)

    _, _, stats = _write_partial(tmp_path, [first, repeat], fetch=fetch, kept=kept)
    assert calls == [] and (stats.responses, stats.revisits) == (1, 1)
    with open(warc, "rb") as fh:
        recs = list(ArchiveIterator(fh))
        assert recs[1].rec_headers.get_header("WARC-Refers-To-Target-URI") == first.original
    assert len(salvage_warc(warc, journal)) == 2


def test_a_rebuilt_redirect_is_never_what_later_captures_repeat() -> None:
    from ia_foss_web.backfill import CdxRow

    rows = [
        CdxRow("org,x)/a", "20170430001831", "http://x.org/a", "text/html", "301", "SAME", 1),
        CdxRow("org,x)/a", "20170606021228", "http://x.org/a", "text/html", "301", "SAME", 1),
    ]
    asked: list[str] = []

    def fetch(row):
        asked.append(row.timestamp)
        return Fetched(301, [("x-archive-orig-Location", "https://x.org/a")], b"", rebuilt=True)

    out = io.BytesIO()
    stats = write_warc(rows, fetch, out)
    assert asked == ["20170430001831", "20170606021228"]  # each one looked up, none a "repeat"
    assert (stats.responses, stats.revisits, stats.digest_mismatches) == (2, 0, 0)


def test_an_import_never_gives_up_on_a_busy_web_archive() -> None:
    """Hours of "slow down" make an import slower, never shorter: by default the client keeps
    waiting (each wait at most MAX_SLOW_WAIT) until web.archive.org answers again."""
    import httpx

    from ia_foss_web.backfill import MAX_SLOW_WAIT, CdxRow

    answers = iter([429] * 40)  # 40 refusals in a row: about ten hours of waiting

    def handler(request: httpx.Request) -> httpx.Response:
        if next(answers, None):
            return httpx.Response(429, headers={"retry-after": "60"})
        return httpx.Response(200, headers={"x-archive-src": "a.warc.gz"}, stream=httpx.ByteStream(b"page"))

    client, waits = _client(handler)
    row = CdxRow("org,x)/a", "20070717115417", "http://x.org/a", "text/html", "200", "-", 1)
    assert client.fetch(row).body == b"page"
    assert len(waits) == 40 and max(waits) == MAX_SLOW_WAIT
    assert sum(waits) > 9 * 3600


def test_a_page_sent_compressed_and_stored_without_saying_so_is_found() -> None:
    import gzip

    from warcio.statusandheaders import StatusAndHeaders
    from warcio.warcwriter import WARCWriter

    from ia_foss_web.backfill_repair import compressed_but_not_said

    def record(headers, body):
        out = io.BytesIO()
        w = WARCWriter(out, gzip=True)
        http = StatusAndHeaders("200 OK", headers, protocol="HTTP/1.1")
        rec = w.create_warc_record("http://x.org/", "response", payload=io.BytesIO(body), http_headers=http)
        w.write_record(rec)
        return out.getvalue()

    import os

    gz = gzip.compress(os.urandom(50_000))
    html = [("Content-Type", "text/html")]
    assert compressed_but_not_said(record(html, gz))
    assert compressed_but_not_said(record(html, gz)[:2000])  # its first bytes are enough
    assert not compressed_but_not_said(record([*html, ("Content-Encoding", "gzip")], gz))
    assert not compressed_but_not_said(record([("Content-Type", "application/x-gzip")], gz))  # a .gz file
    assert not compressed_but_not_said(record([("Content-Type", "text/html")], b"<p>hi</p>"))
