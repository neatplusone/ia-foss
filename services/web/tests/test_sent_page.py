"""A captured redirect that also sent a page of its own (sent_page.py), end to end: fetched from the
Wayback as it hands such a capture out, stored with both, replayed as a redirect, downloaded raw
with both, shown "as sent" in the second replay collection, and repaired when an earlier import
stored it without where it led."""
# ruff: noqa: E501
from __future__ import annotations

import io

import httpx
import pytest
from fastapi.testclient import TestClient
from test_backfill import _client
from warcio.archiveiterator import ArchiveIterator
from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

import ia_foss_web.app as app_module
from ia_foss_web import backfill_repair, sent_page
from ia_foss_web.app import app
from ia_foss_web.backfill import CdxRow, parse_target, write_warc
from ia_foss_web.config import settings
from ia_foss_web.ingest import ingest_warc
from ia_foss_web.models import Capture

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

HOST = "sent-page.test"
TS = "20230215191142"
HOME = f"https://{HOST}/"
LOGIN = f"https://{HOST}/login"
# A page rendered into the redirect (made up; the real one held personal data)
PAGE = ("<html><head><title>Inside</title></head><body>" + "<p>row</p>" * 600 + "</body></html>").encode()
MOVED = b"<html><body>Moved <a href='/new'>here</a></body></html>"  # a server's note: not a page


def _wayback(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    # a real playback (x-archive-src) of a 302 that carried a page; the original Location is only
    # in the Wayback's own `location`, pointing at its copy
    if path == f"/web/{TS}id_/{HOME}":
        return httpx.Response(
            302,
            headers={
                "x-archive-src": "SPN-crawl/SPN-00096.warc.gz",
                "location": f"https://web.archive.org/web/{TS}id_/{LOGIN}",
                "content-type": "text/html; charset=utf-8",
            },
            stream=httpx.ByteStream(PAGE),
        )
    if path == f"/web/{TS}id_/https://{HOST}/old":
        return httpx.Response(
            301,
            headers={"x-archive-src": "a.warc.gz", "location": f"https://web.archive.org/web/{TS}id_/https://{HOST}/new", "content-type": "text/html"},
            stream=httpx.ByteStream(MOVED),
        )
    raise AssertionError(path)


@pytest.fixture
def imported(ingested, session, tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(app_module, "_warc_store", None)
    sent_page._cache.clear()
    client, _ = _client(_wayback)
    rows = [
        CdxRow("test,sent-page)/", TS, HOME, "text/html", "302", "-", len(PAGE)),
        CdxRow("test,sent-page)/old", TS, f"https://{HOST}/old", "text/html", "301", "-", len(MOVED)),
    ]
    path = tmp_path / "sent-page-import.warc.gz"
    with open(path, "wb") as out:
        stats = write_warc(rows, client.fetch, out)
    assert stats.responses == 2
    ingest_warc(session, path, collection_slug="backfill", visibility="public", source="backfill")
    yield path
    session.query(Capture).filter(Capture.urlkey.startswith("test,sent-page)")).delete(synchronize_session=False)
    session.commit()


def _cap(session, path: str = "/") -> Capture:
    return session.query(Capture).filter(Capture.urlkey == f"test,sent-page){path}").one()


def test_the_import_keeps_the_redirect_and_the_page_it_sent(imported, session) -> None:
    found = []
    with open(imported, "rb") as fh:
        for r in ArchiveIterator(fh):
            if r.rec_headers["WARC-Target-URI"] == HOME:
                h = r.http_headers
                found.append((h.get_statuscode(), h.get_header("Location"), h.get_header("Content-Length"), r.content_stream().read()))
    assert found == [("302", LOGIN, str(len(PAGE)), PAGE)]
    cap = _cap(session)
    assert (cap.status, cap.redirect_target) == (302, LOGIN)


def test_the_raw_download_has_both(imported) -> None:
    resp = TestClient(app).get(f"/web/{TS}id_/{HOME}", follow_redirects=False)
    assert resp.status_code == 302
    assert resp.headers["location"] == f"/web/{TS}id_/{LOGIN}"
    assert resp.content == PAGE


def _cdxj(client, feed: str, url: str) -> dict:
    import json

    (line,) = [ln for ln in client.get(feed, params={"url": url}).text.splitlines() if ln]
    return json.loads(line.split(" ", 2)[2])


def test_shown_as_sent_the_redirect_is_the_page_it_sent(imported) -> None:
    client = TestClient(app)
    # the ordinary collection: a redirect, as the Wayback replays it
    plain = _cdxj(client, "/internal/cdx", HOME)
    assert plain["status"] == "302" and not plain["filename"].startswith("as-sent~")
    # the "as sent" one: a page, in a record of its own
    row = _cdxj(client, "/internal/cdx-as-sent", HOME)
    assert row["status"] == "200" and row["offset"] == "0"
    assert row["filename"].startswith(sent_page.PREFIX)
    n = int(row["length"])
    got = client.get(f"/internal/warc/{row['filename']}", headers={"range": f"bytes=0-{n - 1}"})
    assert got.status_code == 206 and len(got.content) == n
    records = []
    for rec in ArchiveIterator(io.BytesIO(got.content)):
        h = rec.http_headers
        records.append((rec.rec_type, rec.rec_headers["WARC-Target-URI"], h.get_statuscode(), h.get_header("Location"),
                        h.get_header("Content-Type"), rec.content_stream().read()))
    assert records == [("response", HOME, "200", None, "text/html; charset=utf-8", PAGE)]
    # rebuilt the same, byte for byte, when asked again (the index gave pywb its length)
    sent_page._cache.clear()
    assert client.get(f"/internal/warc/{row['filename']}").content == got.content
    # a server's short "moved" note is no page: a redirect in both collections
    old = _cdxj(client, "/internal/cdx-as-sent", f"https://{HOST}/old")
    assert old["status"] == "301" and not old["filename"].startswith("as-sent~")
    assert client.get(f"/internal/warc/{sent_page.record_name(_cap_id(client))}").status_code == 404


def _cap_id(client) -> str:
    # the capture id of the short redirect: not a page sent, so no "as sent" record
    from ia_foss_web.session import get_sessionmaker

    with get_sessionmaker()() as s:
        return _cap(s, "/old").capture_id


def test_an_as_sent_record_follows_what_visitors_may_see(imported, session) -> None:
    from ia_foss_web.ids import new_ulid
    from ia_foss_web.models import Exclusion

    client = TestClient(app)
    name = _cdxj(client, "/internal/cdx-as-sent", HOME)["filename"]
    exc = Exclusion(id=new_ulid(), type="surt_exact", target="test,sent-page)/", reason="test")
    session.add(exc)
    session.commit()
    try:
        assert client.get(f"/internal/warc/{name}").status_code == 404
        assert client.get("/internal/warc/as-sent~../etc.warc.gz").status_code == 404
    finally:
        session.delete(session.get(Exclusion, exc.id))
        session.commit()


def test_a_redirect_stored_without_where_it_led_is_repaired_even_with_a_page(ingested, session, tmp_path, monkeypatch) -> None:
    """The shape an import made before the fix: the status and the page, no Location."""
    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    path = tmp_path / "sent-page-old.warc.gz"
    with open(path, "wb") as out:
        writer = WARCWriter(out, gzip=True)
        http = StatusAndHeaders("302 Found", [("Content-Type", "text/html"), ("Content-Length", str(len(PAGE)))], protocol="HTTP/1.1")
        writer.write_record(writer.create_warc_record(HOME, "response", payload=io.BytesIO(PAGE), http_headers=http,
                                                      warc_headers_dict={"WARC-Date": "2023-02-15T19:11:42Z"}))
    ingest_warc(session, path, collection_slug="backfill", visibility="public", source="backfill")
    try:
        assert backfill_repair.check(session, None, parse_target(HOST)) >= 1
        cap = _cap(session)
        assert backfill_repair.REFETCH in (cap.provenance or {})
    finally:
        session.query(Capture).filter(Capture.urlkey.startswith("test,sent-page)")).delete(synchronize_session=False)
        session.commit()


def test_what_counts_as_a_page_sent() -> None:
    assert sent_page.sent_a_page("302", len(PAGE))
    assert not sent_page.sent_a_page("302", len(MOVED))
    assert not sent_page.sent_a_page("200", len(PAGE))
    assert not sent_page.sent_a_page("304", len(PAGE))
    assert not sent_page.sent_a_page("-", "-")
    assert sent_page.capture_of(sent_page.record_name("01HZZZZZZZZZZZZZZZZZZZZZZZ")) == "01HZZZZZZZZZZZZZZZZZZZZZZZ"
    assert sent_page.capture_of("as-sent~../x.warc.gz") is None


def test_the_exports_keep_the_page_it_sent(imported) -> None:
    import zipfile

    client = TestClient(app)
    # /login was never captured: the offline copy is the page the redirect carried
    resp = client.get(f"/web/{TS}zip_/{HOME}")
    assert resp.status_code == 200, resp.text
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        (index,) = [n for n in zf.namelist() if n.endswith("/index.html")]
        assert "<title>Inside</title>" in zf.read(index).decode()
    # the web archive holds the stored record as it is: the redirect and the page
    resp = client.get(f"/web/{TS}wacz_/{HOME}")
    assert resp.status_code == 200, resp.text
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        found = []
        for rec in ArchiveIterator(io.BytesIO(zf.read("archive/page.warc.gz"))):
            found.append((rec.http_headers.get_statuscode(), rec.http_headers.get_header("Location"), rec.content_stream().read()))
    assert found == [("302", LOGIN, PAGE)]
