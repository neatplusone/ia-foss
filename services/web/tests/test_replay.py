"""DB-backed acceptance tests for raw ``id_`` replay (CONTRACT §5, replay-security §4c).

Ingests ``fixtures/synth/synthetic.warc.gz`` and exercises ``GET /web/{ts}id_/{url}`` against the
WarcStore pointed at the fixture dir. Covers README criteria 1–7 for replay plus the §4c delivery
contract and the ``im_``/rewritten → 501 boundary. Requires a ``*_test`` DB (see conftest).
"""

from __future__ import annotations

import io
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from surt import surt

import ia_foss_web.app as app_module
from ia_foss_web.app import app
from ia_foss_web.config import settings
from ia_foss_web.ids import new_ulid, sha1_b32
from ia_foss_web.ingest import ingest_warc
from ia_foss_web.models import Capture, Exclusion, StorageObject
from ia_foss_web.replay import resolve_capture

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "synth"
T1 = "20260102030405"
T2 = "20260304050607"

# Fixture digests (bare base32 SHA-1), from fixtures/synth/README.md.
DIGEST = {
    "/": "QQ3IES3HQ7NDD7SVLMD6ATO4XFM34AHQ",
    "/page2.html": "OIGLVTAQ4ZQM4DLFYLJO3XGISB6IU6VD",
    "/style.css": "6LUDSV3BO5B3XJC7MJWIDE73CEC2MPRH",
    "/image.png": "YPOLIGEJSTIABMOE2WMTMKKMRZGOL3BX",
}
CTYPE = {"/": "text/html", "/page2.html": "text/html", "/style.css": "text/css", "/image.png": "image/png"}


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """A TestClient with the WarcStore pointed at the fixture dir."""
    monkeypatch.setattr(settings, "warc_store_dir", str(FIXTURE_DIR))
    monkeypatch.setattr(app_module, "_warc_store", None)
    return TestClient(app)


def _id_path(ts: str, path: str, mod: str = "id_") -> str:
    # Scheme-less target, as the UI builds it (stripScheme): /web/{ts}{mod}/{host}{path}
    return f"/web/{ts}{mod}/example-archive.test{path}"


# --- criterion 1: 200 with exact bytes (digest) + archived Content-Type -------
@pytest.mark.parametrize("path", ["/", "/page2.html", "/style.css", "/image.png"])
def test_identity_200_exact_bytes(ingested, client, path):
    resp = client.get(_id_path(T1, path))
    assert resp.status_code == 200
    assert sha1_b32(resp.content) == DIGEST[path]  # exact stored bytes
    assert resp.headers["content-type"].split(";")[0] == CTYPE[path]


# --- criterion 8: §4c delivery headers ----------------------------------------
def test_identity_delivery_headers(ingested, client):
    resp = client.get(_id_path(T1, "/page2.html"))
    assert resp.status_code == 200
    h = resp.headers
    assert h["content-disposition"] == 'attachment; filename="page2.html"'
    assert h["x-content-type-options"] == "nosniff"
    assert h["content-security-policy"] == "default-src 'none'; sandbox; frame-ancestors 'none'"
    assert h["cross-origin-resource-policy"] == "same-origin"
    assert h["cross-origin-opener-policy"] == "same-origin"
    assert h["referrer-policy"] == "no-referrer"
    assert h["cache-control"] == "private, no-store"
    assert "transfer-encoding" not in h  # transfer framing stripped (R2)
    assert int(h["content-length"]) == len(resp.content)  # Content-Length from body


# --- criterion 2: captured redirect -------------------------------------------
def test_identity_redirect(ingested, client):
    resp = client.get(_id_path(T1, "/old.html"), follow_redirects=False)
    assert resp.status_code == 301
    # On to the download of where it led, on this same address — never to the live web (a
    # browser saves nothing from a redirect, so a bare 301 here downloaded nothing at all).
    assert resp.headers["location"] == f"/web/{T1}id_/https://example-archive.test/"
    assert "x-archive-orig-location" in resp.headers
    followed = client.get(resp.headers["location"])
    assert followed.status_code == 200
    assert followed.headers["content-disposition"].startswith("attachment")


def test_a_redirect_that_leads_nowhere_else_is_handed_out_as_a_file():
    from ia_foss_web.replay import IdentityResponse, archived_redirect

    def r(location, status=302, url="http://x.org/a"):
        return IdentityResponse(status, "text/html", location, None, b"moved", url)

    key = "org,x)/a"
    assert archived_redirect(r("/b"), key, T1, "id_") == f"/web/{T1}id_/http://x.org/b"
    assert archived_redirect(r("https://y.org/"), key, T1, "id_") == f"/web/{T1}id_/https://y.org/"
    # http -> https of the same address would come straight back to this capture
    assert archived_redirect(r("https://x.org/a"), key, T1, "id_") is None
    assert archived_redirect(r("javascript:alert(1)"), key, T1, "id_") is None
    assert archived_redirect(r(None), key, T1, "id_") is None
    assert archived_redirect(r("/b", status=200), key, T1, "id_") is None


# --- criterion 3 vs 4: captured 404 (from WARC) vs honest 404 (never captured) -
def test_captured_404_replays_from_warc(ingested, client):
    resp = client.get(_id_path(T1, "/missing.html"))
    assert resp.status_code == 404
    # Served from the WARC → carries the download headers + a body (distinct from honest 404).
    assert resp.headers.get("content-disposition", "").startswith("attachment")
    assert len(resp.content) > 0


def test_honest_404_for_uncaptured(ingested, client):
    resp = client.get(_id_path(T1, "/never.html"))
    assert resp.status_code == 404
    assert resp.json()["error"] == "not in archive"
    assert "content-disposition" not in resp.headers


# --- public mode: raw id_ is served ONLY at the download address (replay-security §1,§4) ---------
# Keyed off `public_requested()`, not the bare `public_mode` flag: the prod compose wires the
# web-engine with IA_MODE=public but NOT IA_FOSS_WEB_PUBLIC_MODE. `/` at T1 otherwise 200s (see
# test_identity_200_exact_bytes), so a 404 here proves the guard fired.
DL = "https://dl.example.org"


@pytest.mark.parametrize("via_ia_mode", [False, True])
def test_public_mode_serves_raw_id_only_at_the_download_address(ingested, client, monkeypatch, via_ia_mode):
    monkeypatch.setattr(settings, "public_mode", not via_ia_mode)
    monkeypatch.setattr(settings, "ia_mode", "public" if via_ia_mode else None)
    monkeypatch.setattr(settings, "download_base_url", DL)
    # reached any other way: the engine's own name, the app address, the replay address
    for host in (None, "app.example.com", "replay.example.net", "dl.example.org.evil.test"):
        resp = client.get(_id_path(T1, "/"), headers={"host": host} if host else {})
        assert resp.status_code == 404, host
        assert "content-disposition" not in resp.headers  # no bytes delivered
    ok = client.get(_id_path(T1, "/"), headers={"host": "DL.example.org"})
    assert ok.status_code == 200
    assert ok.headers["content-disposition"].startswith("attachment")
    assert ok.headers["x-content-type-options"] == "nosniff"
    assert ok.headers["cache-control"] == "private, no-store"
    assert "sandbox" in ok.headers["content-security-policy"]
    assert "set-cookie" not in ok.headers and "location" not in ok.headers


def test_public_mode_paces_raw_downloads_per_visitor(ingested, client, monkeypatch):
    monkeypatch.setattr(settings, "ia_mode", "public")
    monkeypatch.setattr(settings, "download_base_url", DL)
    monkeypatch.setattr(settings, "capture_export_per_minute", 3)
    app_module._export_hits.clear()
    get = lambda who: client.get(  # noqa: E731
        _id_path(T1, "/"), headers={"host": "dl.example.org", "x-ia-client-ip": who}
    ).status_code
    assert [get("203.0.113.9") for _ in range(5)] == [200, 200, 200, 429, 429]
    assert get("198.51.100.4") == 200  # someone else is not affected
    # a request refused for arriving at the wrong address does not use anyone's allowance
    app_module._export_hits.clear()
    client.get(_id_path(T1, "/"), headers={"host": "app.example.com", "x-ia-client-ip": "203.0.113.9"})
    assert app_module._export_hits == {}


def test_public_mode_without_a_download_address_serves_nothing(ingested, client, monkeypatch):
    monkeypatch.setattr(settings, "ia_mode", "public")
    monkeypatch.setattr(settings, "download_base_url", None)
    assert client.get(_id_path(T1, "/"), headers={"host": ""}).status_code == 404
    assert client.get(_id_path(T1, "/")).status_code == 404


def test_export_can_be_switched_off_everywhere(ingested, client, monkeypatch):
    monkeypatch.setattr(settings, "capture_export", False)
    assert client.get(_id_path(T1, "/")).status_code == 404
    monkeypatch.setattr(settings, "ia_mode", "public")
    monkeypatch.setattr(settings, "download_base_url", DL)
    assert client.get(_id_path(T1, "/"), headers={"host": "dl.example.org"}).status_code == 404


def test_impossible_timestamp_is_400_not_500(ingested, client):
    # Feb 30 is a syntactically-14-digit but impossible date — a clean client error (R2-02).
    resp = client.get(_id_path("20260230000000", "/"))
    assert resp.status_code == 400
    assert resp.json()["error"] == "invalid timestamp"


# --- criterion 5: revisit resolves body to the original -----------------------
def test_revisit_resolves_original_payload(ingested, client):
    resp = client.get(_id_path(T2, "/"))  # "/" at T2 is a warc/revisit of T1
    assert resp.status_code == 200
    assert sha1_b32(resp.content) == DIGEST["/"]  # the T1 payload bytes


# --- criterion 6: nearest timestamp by true epoch distance --------------------
def test_nearest_timestamp_resolution(ingested, session):
    cap = resolve_capture(session, "https://example-archive.test/", "20260201000000", anonymous=True)
    assert cap is not None
    assert cap.timestamp == T1  # Feb 1 is closer to Jan 2 (T1) than Mar 4 (T2)


# --- criterion 9: im_ and rewritten/bare are NOT served raw -> 501 ------------
@pytest.mark.parametrize("mod", ["im_", "mp_", "if_", "js_", "cs_", "oe_", ""])
def test_rewritten_and_embed_are_501(ingested, client, mod):
    resp = client.get(_id_path(T1, "/page2.html", mod=mod), follow_redirects=False)
    assert resp.status_code == 501
    assert "pywb" in resp.json()["error"]


# --- criterion 7: authz — excluded / private captures are not served ----------
def test_excluded_capture_not_served(ingested, client, session):
    key = surt("https://example-archive.test/style.css")
    exc = Exclusion(id=new_ulid(), type="surt_exact", target=key, reason="test")
    session.add(exc)
    session.commit()
    try:
        resp = client.get(_id_path(T1, "/style.css"))
        assert resp.status_code == 404
        assert resp.json()["error"] == "not in archive"
    finally:
        session.delete(session.get(Exclusion, exc.id))
        session.commit()


def test_private_capture_not_served_to_anon(ingested, session):
    key = surt("https://example-archive.test/image.png")
    cap = session.query(Capture).filter(Capture.urlkey == key).first()
    assert cap is not None
    original = cap.visibility
    cap.visibility = "private"
    session.commit()
    url = "https://example-archive.test/image.png"
    try:
        assert resolve_capture(session, url, T1, anonymous=True) is None
        # A non-anonymous resolver still sees it (the private row exists).
        assert resolve_capture(session, url, T1, anonymous=False) is not None
    finally:
        cap.visibility = original
        session.commit()


# --- §8.4: only `published` storage objects may be referenced (R2) -------------
def test_unpublished_segment_not_served(ingested, client, session):
    """A published capture whose WARC segment is open/sealed (not published) is not servable
    (CONTRACT §8.4). Sealing the fixture segment → honest 404; bytes are never read."""
    segs = session.query(StorageObject).all()
    saved = {s.id: s.status for s in segs}
    for s in segs:
        s.status = "sealed"
    session.commit()
    try:
        resp = client.get(_id_path(T1, "/page2.html"))
        assert resp.status_code == 404
        assert resp.json()["error"] == "not in archive"
        url = "https://example-archive.test/page2.html"
        assert resolve_capture(session, url, T1, anonymous=True) is None
    finally:
        for s in session.query(StorageObject).all():
            s.status = saved.get(s.id, "published")
        session.commit()


def test_revisit_original_on_unpublished_segment_is_404(ingested, client, session):
    """The revisit's own segment is published, but its payload-bearing original is moved onto a
    sealed segment → the body is not servable → honest 404 (fail closed, R2)."""
    key = surt("https://example-archive.test/")
    revisit = (
        session.query(Capture)
        .filter(Capture.urlkey == key, Capture.record_type == "revisit")
        .first()
    )
    assert revisit is not None and revisit.refers_to_capture_id
    original = session.get(Capture, revisit.refers_to_capture_id)
    assert original is not None
    original_id = original.capture_id
    saved_seg = original.warc_segment_id
    assert saved_seg is not None  # the fixture original must start on a real segment
    sealed = StorageObject(id=new_ulid(), storage_key="unpublished.warc.gz", status="sealed")
    session.add(sealed)
    session.flush()
    session.execute(
        update(Capture).where(Capture.capture_id == original_id).values(warc_segment_id=sealed.id)
    )
    session.commit()
    try:
        resp = client.get(_id_path(revisit.timestamp, "/"))
        assert resp.status_code == 404
        assert resp.json()["error"] == "not in archive"
    finally:
        # Explicit UPDATE (not ORM attribute assignment) so the shared fixture row is restored
        # regardless of identity-map/expire state after the intervening request + commit.
        session.execute(
            update(Capture).where(Capture.capture_id == original_id).values(warc_segment_id=saved_seg)
        )
        stray = session.get(StorageObject, sealed.id)
        if stray is not None:
            session.delete(stray)
        session.commit()


# --- R1: resource records (no HTTP envelope) keep their WARC Content-Type ------
def _revisit_and_original(session):
    key = surt("https://example-archive.test/")
    revisit = (
        session.query(Capture)
        .filter(Capture.urlkey == key, Capture.record_type == "revisit")
        .first()
    )
    assert revisit is not None and revisit.refers_to_capture_id
    return revisit, revisit.refers_to_capture_id


@pytest.mark.parametrize(
    "change",
    [{"visibility": "private"}, {"visibility": "unlisted"}, {"published": False}],
)
def test_revisit_never_serves_an_original_it_could_not_show(ingested, client, session, change):
    """A public revisit borrowing the body of a private, unlisted or withdrawn original is a 404:
    a WARC anyone can write must not open up a page that is not shown itself."""
    revisit, original_id = _revisit_and_original(session)
    before = (
        session.query(Capture.visibility, Capture.published)
        .filter(Capture.capture_id == original_id)
        .one()
    )
    session.execute(update(Capture).where(Capture.capture_id == original_id).values(**change))
    session.commit()
    try:
        resp = client.get(_id_path(revisit.timestamp, "/"))
        assert resp.status_code == 404
        assert resp.json()["error"] == "not in archive"
    finally:
        session.execute(
            update(Capture)
            .where(Capture.capture_id == original_id)
            .values(visibility=before.visibility, published=before.published)
        )
        session.commit()
    # Back as it was: served again.
    assert client.get(_id_path(revisit.timestamp, "/")).status_code == 200


def test_revisit_of_an_excluded_original_is_404(ingested, client, session):
    revisit, original_id = _revisit_and_original(session)
    exc = Exclusion(id=new_ulid(), type="capture", target=original_id, reason="test")
    session.add(exc)
    session.commit()
    try:
        assert client.get(_id_path(revisit.timestamp, "/")).status_code == 404
    finally:
        session.delete(session.get(Exclusion, exc.id))
        session.commit()


def test_private_revisit_may_borrow_from_a_public_original(ingested, session):
    """The rule only stops a body from becoming MORE visible: a private revisit of a public page
    is fine (its owner sees what everyone sees)."""
    from ia_foss_web.replay import original_servable_for

    revisit, original_id = _revisit_and_original(session)
    original = session.get(Capture, original_id)
    revisit.visibility = "private"
    try:
        assert original_servable_for(session, revisit, original)
        original.visibility = "private"
        assert original_servable_for(session, revisit, original)
        revisit.visibility = "public"
        assert not original_servable_for(session, revisit, original)
    finally:
        session.rollback()


def test_ingest_does_not_link_a_public_revisit_to_a_private_original(_schema, session, tmp_path):
    """Indexing: a revisit in a public file is not matched to a private capture with the same
    address and digest (it stays dangling, so it never serves that body)."""
    from warcio.statusandheaders import StatusAndHeaders
    from warcio.warcwriter import WARCWriter

    from ia_foss_web.ingest import ingest_warc

    url = "https://private-original.test/secret"
    body = b"only the owner may see this"

    def write(name, kind):
        path = tmp_path / name
        with open(path, "wb") as fh:
            w = WARCWriter(fh, gzip=True)
            http = StatusAndHeaders("200 OK", [("Content-Type", "text/plain")], protocol="HTTP/1.1")
            if kind == "response":
                rec = w.create_warc_record(
                    url, "response", payload=io.BytesIO(body), http_headers=http,
                    warc_headers_dict={"WARC-Date": "2026-01-01T00:00:00Z"},
                )
            else:
                digest = "sha1:" + sha1_b32(body)
                rec = w.create_revisit_record(
                    url, digest=digest, refers_to_uri=url, refers_to_date="2026-01-01T00:00:00Z",
                    http_headers=http,
                )
                rec.rec_headers.replace_header("WARC-Date", "2026-02-01T00:00:00Z")
            w.write_record(rec)
        return path

    ingest_warc(
        session, write("private.warc.gz", "response"), collection_slug="priv-test", visibility="private"
    )
    stats = ingest_warc(
        session, write("public.warc.gz", "revisit"), collection_slug="pub-test", visibility="public"
    )
    assert stats.revisits_resolved == 0 and stats.revisits_dangling == 1
    rev = (
        session.query(Capture)
        .filter(Capture.urlkey == surt(url), Capture.record_type == "revisit")
        .one()
    )
    assert rev.refers_to_capture_id is None


def test_resource_record_preserves_warc_content_type(_schema, session, tmp_path, monkeypatch):
    """A WARC ``resource`` record has no HTTP layer; ingest takes its MIME from the WARC record
    header, so replay must too — else the archived Content-Type is lost to octet-stream (R1).
    Resource records carry no HTTP status → the app serves an implicit 200."""
    from io import BytesIO

    from warcio.warcwriter import WARCWriter

    body = b"<svg xmlns='http://www.w3.org/2000/svg'><rect/></svg>"
    uri = "https://example-archive.test/logo.svg"
    warc_path = tmp_path / "resource.warc.gz"
    with warc_path.open("wb") as fh:
        writer = WARCWriter(fh, gzip=True)
        rec = writer.create_warc_record(
            uri, "resource", payload=BytesIO(body), warc_content_type="image/svg+xml",
        )
        writer.write_record(rec)

    ingest_warc(session, warc_path, collection_slug="resource-test", visibility="public")
    session.commit()

    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(app_module, "_warc_store", None)
    client = TestClient(app)
    try:
        # The sole capture of this URL → nearest-match resolves it for any valid timestamp.
        resp = client.get("/web/20260101000000id_/example-archive.test/logo.svg")
        assert resp.status_code == 200
        assert resp.content == body  # exact stored bytes
        assert resp.headers["content-type"] == "image/svg+xml"  # from the WARC record header
        assert resp.headers.get("content-disposition", "").startswith("attachment")
    finally:
        cap = session.query(Capture).filter(Capture.urlkey == surt(uri)).first()
        if cap is not None:
            session.delete(cap)
        seg = (
            session.query(StorageObject)
            .filter(StorageObject.storage_key == "resource.warc.gz")
            .one_or_none()
        )
        if seg is not None:
            session.delete(seg)
        session.commit()


def test_read_meta_resource_vs_headerless_revisit(tmp_path):
    """``_read_meta`` takes the WARC Content-Type ONLY for resource records (R1). A headerless
    revisit that carries a WARC container Content-Type must report all-absent metadata, so
    ``read_identity`` borrows the original's status/CT/Location — never the container MIME
    (``application/http; msgtype=response``) and never an implicit 200 (R2DELTA-01)."""
    from io import BytesIO
    from types import SimpleNamespace

    from warcio.warcwriter import WARCWriter

    from ia_foss_web.replay import _read_meta
    from ia_foss_web.warcstore import LocalFsWarcStore

    store = LocalFsWarcStore(str(tmp_path))

    def _meta_of(name, write) -> tuple:
        path = tmp_path / name
        with path.open("wb") as fh:
            write(WARCWriter(fh, gzip=True))
        seg = SimpleNamespace(storage_key=name)
        cap = SimpleNamespace(warc_segment=seg, warc_offset=0, warc_record_length=path.stat().st_size)
        return _read_meta(store, cap)

    def _resource(w):
        w.write_record(
            w.create_warc_record(
                "https://example-archive.test/logo.svg", "resource",
                payload=BytesIO(b"<svg/>"), warc_content_type="image/svg+xml",
            )
        )

    def _headerless_revisit(w):
        rec = w.create_revisit_record(
            "https://example-archive.test/page.html",
            digest="sha1:QQ3IES3HQ7NDD7SVLMD6ATO4XFM34AHQ",
            refers_to_uri="https://example-archive.test/page.html",
            refers_to_date="2026-01-02T03:04:05Z",
        )
        # Writers may stamp the container type on a headerless revisit; it must NOT leak as the MIME.
        rec.rec_headers.replace_header("Content-Type", "application/http; msgtype=response")
        w.write_record(rec)

    # Resource: the WARC record Content-Type is the resource's real MIME → preserved.
    assert _meta_of("resource.warc.gz", _resource) == (None, "image/svg+xml", None, None)
    # Headerless revisit: container framing is NOT a MIME → all-absent, fallback to the original.
    assert _meta_of("revisit.warc.gz", _headerless_revisit) == (None, None, None, None)


# --- R3: nearest-lookup edges (predecessor-only / successor-only) --------------
def test_nearest_before_all_returns_earliest(ingested, session):
    cap = resolve_capture(session, "https://example-archive.test/", "20250101000000", anonymous=True)
    assert cap is not None and cap.timestamp == T1  # before all → successor (earliest)


def test_nearest_after_all_returns_latest(ingested, session):
    cap = resolve_capture(session, "https://example-archive.test/", "20270101000000", anonymous=True)
    assert cap is not None and cap.timestamp == T2  # after all → predecessor (latest)


def test_ingest_skips_an_overlong_address_and_keeps_the_rest(_schema, session, tmp_path):
    """One record with an enormous address must not make the whole file fail to import.

    The lookup index on the canonical address has a size limit per entry; before the cap, a single
    such record aborted the import of every other page in the same file.
    """
    import random
    from io import BytesIO

    from warcio.warcwriter import WARCWriter

    rnd = random.Random(7)
    junk = "".join(rnd.choice("abcdefghijklmnopqrstuvwxyz0123456789") for _ in range(9000))
    good = f"https://overlong-{new_ulid().lower()}.invalid/page"
    bad = f"https://overlong-{new_ulid().lower()}.invalid/?blob={junk}"
    warc_path = tmp_path / "overlong.warc.gz"
    with warc_path.open("wb") as fh:
        writer = WARCWriter(fh, gzip=True)
        for uri in (bad, good):
            writer.write_record(
                writer.create_warc_record(
                    uri, "resource", payload=BytesIO(b"<p>hi</p>"), warc_content_type="text/html",
                )
            )

    stats = ingest_warc(session, warc_path, collection_slug="overlong-test", visibility="public")
    session.commit()

    assert stats.captures_written == 1
    assert stats.addresses_too_long == 1
    assert session.query(Capture).filter(Capture.original_url == good).count() == 1
    assert session.query(Capture).filter(Capture.original_url == bad).count() == 0
