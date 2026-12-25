"""Tests for the public text-diff endpoint and its pure diff core (slice C3a).

Pure tests (``compute_text_diff``) need no DB: a known small edit surfaces as delete+insert, identical
text is no-change, and two large/pathological inputs complete well under a second (the difflib DoS
bound — mirrors ``test_simhash.py::test_hostile_markup_is_linear``).

DB-backed tests exercise ``GET /web/diff-text`` end to end against ingested WARCs: identical captures
→ no-change; a non-text capture → the "no text diff" shape; a never-captured / private URL →
not-found with no existence leak; malformed params → 400. Require a ``*_test`` DB (see conftest).
"""

from __future__ import annotations

import time
from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from surt import surt
from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

import ia_foss_web.app as app_module
import ia_foss_web.textdiff as textdiff_module
from ia_foss_web.app import app
from ia_foss_web.config import settings
from ia_foss_web.ingest import ingest_warc
from ia_foss_web.models import Capture, StorageObject
from ia_foss_web.textdiff import _MAX_DIFF_TOKENS, compute_text_diff

_HAS_DB = settings.database_url.rstrip("/").endswith("_test")
_db = pytest.mark.skipif(not _HAS_DB, reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)")

FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "synth"
T1 = "20260102030405"
T2 = "20260304050607"

# A tiny 1x1 PNG (valid header + IHDR), enough that ingest records it as image/png (non-text).
_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x00IEND\xaeB`\x82"
)


# --- pure: compute_text_diff --------------------------------------------------

def test_identical_text_is_no_change():
    d = compute_text_diff("the quick brown fox", "the quick brown fox")
    assert d.changed is False
    assert d.truncated is False
    assert all(s["op"] == "equal" for s in d.segments)


def test_both_empty_is_no_change():
    d = compute_text_diff("", "")
    assert d.changed is False
    assert d.segments == []


def test_small_edit_shows_delete_and_insert():
    # One word swapped in the middle → the old word is a delete, the new word an insert; the
    # surrounding words stay equal. Mirrors archive.org's yellow=removed / blue=added highlighting.
    d = compute_text_diff(
        "the quick brown fox jumps the lazy dog",
        "the quick red fox leaps the lazy dog",
    )
    assert d.changed is True
    deletes = " ".join(s["text"] for s in d.segments if s["op"] == "delete")
    inserts = " ".join(s["text"] for s in d.segments if s["op"] == "insert")
    equals = " ".join(s["text"] for s in d.segments if s["op"] == "equal")
    assert "brown" in deletes and "jumps" in deletes
    assert "red" in inserts and "leaps" in inserts
    assert "quick" in equals and "lazy" in equals  # unchanged context preserved


def test_pure_insertion_and_deletion():
    assert any(s["op"] == "insert" for s in compute_text_diff("a b", "a b c d").segments)
    assert any(s["op"] == "delete" for s in compute_text_diff("a b c d", "a b").segments)


@pytest.mark.parametrize(
    "a, b",
    [
        ("word " * 600_000, "word " * 600_000),  # huge but identical (autojunk territory)
        ("word " * 600_000, ("word " * 300_000) + ("other " * 300_000)),  # huge, half-changed
        (" ".join(str(i) for i in range(400_000)), " ".join(str(i) for i in range(400_000, 800_000))),
    ],
)
def test_large_inputs_are_bounded(a, b):
    """Two large/pathological inputs must diff in well under a second — the token cap bounds
    difflib.SequenceMatcher's O(n·m) work, truncating beyond _MAX_DIFF_TOKENS. A regression here
    (e.g. removing the cap) would let a hostile pair of captures pin a CPU. Generous CI bound."""
    start = time.monotonic()
    d = compute_text_diff(a, b)
    assert time.monotonic() - start < 2.0
    assert d.truncated is True  # both sides exceed the cap, so it clipped
    # Never emits more segments than the capped token budget allows.
    assert len(d.segments) <= 2 * _MAX_DIFF_TOKENS


def test_truncation_flag_only_when_over_cap():
    small = compute_text_diff("a b c", "a b d")
    assert small.truncated is False
    big = compute_text_diff("x " * (_MAX_DIFF_TOKENS + 10), "y " * 3)
    assert big.truncated is True


# --- DB-backed: GET /web/diff-text --------------------------------------------

@pytest.fixture
def fixture_client(monkeypatch) -> TestClient:
    """TestClient with the WarcStore pointed at the committed synthetic fixture dir."""
    monkeypatch.setattr(settings, "warc_store_dir", str(FIXTURE_DIR))
    monkeypatch.setattr(app_module, "_warc_store", None)
    return TestClient(app)


def _write_edit_warc(path: Path) -> None:
    """A self-contained WARC: two differing TEXT captures of one URL + one binary capture."""
    host = "https://diff-example.test"
    with path.open("wb") as fh:
        w = WARCWriter(fh, gzip=True)

        def resp(uri, ctype, body, date):
            headers = StatusAndHeaders("200 OK", [("Content-Type", ctype)], protocol="HTTP/1.1")
            w.write_record(
                w.create_warc_record(
                    uri, "response", payload=BytesIO(body), http_headers=headers,
                    warc_headers_dict={"WARC-Date": date},
                )
            )

        resp(
            f"{host}/doc.html", "text/html",
            b"<html><body><h1>News</h1><p>the quick brown fox jumps over the lazy dog "
            b"near the old archive</p></body></html>",
            "2026-05-06T07:08:09Z",
        )
        resp(
            f"{host}/doc.html", "text/html",
            b"<html><body><h1>News</h1><p>the quick red fox leaps over the lazy dog "
            b"near the new archive</p></body></html>",
            "2026-09-10T11:12:13Z",
        )
        resp(f"{host}/pic.png", "image/png", _PNG, "2026-05-06T07:08:09Z")


@pytest.fixture
def edit_client(monkeypatch, session, tmp_path) -> TestClient:
    """Ingest a constructed 3-record WARC, point the store at it, and yield a TestClient.

    Cleans up the captures + storage object it created (the shared *_test DB is also the dev
    engine's), leaving unique-host rows out of other suites' way regardless."""
    warc = tmp_path / "diff.warc.gz"
    _write_edit_warc(warc)
    ingest_warc(session, warc, collection_slug="diff-test", visibility="public")
    session.commit()
    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(app_module, "_warc_store", None)
    try:
        yield TestClient(app)
    finally:
        seg = (
            session.query(StorageObject)
            .filter(StorageObject.storage_key == "diff.warc.gz")
            .one_or_none()
        )
        if seg is not None:
            session.query(Capture).filter(Capture.warc_segment_id == seg.id).delete()
            session.delete(seg)
        session.commit()


DIFF = "/web/diff-text"


@_db
def test_identical_captures_report_no_change(ingested, fixture_client):
    # `/` at T2 is a revisit of T1 → same payload → identical text → no change.
    r = fixture_client.get(DIFF, params={"url": "example-archive.test/", "a": T1, "b": T2})
    assert r.status_code == 200
    body = r.json()
    assert body["text_diff_available"] is True
    assert body["changed"] is False
    assert body["truncated"] is False
    assert body["a"]["timestamp"] == T1 and body["b"]["timestamp"] == T2


@_db
def test_known_edit_surfaces_changed_words(edit_client):
    r = edit_client.get(
        DIFF,
        params={"url": "diff-example.test/doc.html", "a": "20260506070809", "b": "20260910111213"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["text_diff_available"] is True
    assert body["changed"] is True
    deletes = " ".join(s["text"] for s in body["segments"] if s["op"] == "delete")
    inserts = " ".join(s["text"] for s in body["segments"] if s["op"] == "insert")
    assert "brown" in deletes and "old" in deletes
    assert "red" in inserts and "new" in inserts


@_db
def test_non_text_capture_reports_no_text_diff(edit_client):
    r = edit_client.get(
        DIFF,
        params={"url": "diff-example.test/pic.png", "a": "20260506070809", "b": "20260506070809"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["text_diff_available"] is False
    assert "segments" not in body


@_db
def test_never_captured_url_is_not_found(ingested, fixture_client):
    r = fixture_client.get(
        DIFF, params={"url": "example-archive.test/never.html", "a": T1, "b": T2}
    )
    assert r.status_code == 404
    assert r.json()["error"] == "not in archive"


@_db
def test_private_capture_indistinguishable_from_not_found(ingested, fixture_client, session):
    # Darken a URL via an exclusion → both sides resolve to nothing → honest 404, no disclosure.
    from ia_foss_web.ids import new_ulid
    from ia_foss_web.models import Exclusion

    key = surt("https://example-archive.test/page2.html")
    exc = Exclusion(id=new_ulid(), type="surt_exact", target=key, reason="test")
    session.add(exc)
    session.commit()
    try:
        r = fixture_client.get(
            DIFF, params={"url": "example-archive.test/page2.html", "a": T1, "b": T1}
        )
        assert r.status_code == 404
        assert r.json()["error"] == "not in archive"
    finally:
        session.delete(session.get(Exclusion, exc.id))
        session.commit()


@_db
@pytest.mark.parametrize(
    "params",
    [
        {"a": T1, "b": T2},  # missing url
        {"url": "example-archive.test/", "b": T2},  # missing a
        {"url": "example-archive.test/", "a": T1},  # missing b
    ],
)
def test_missing_params_are_400(fixture_client, params):
    r = fixture_client.get(DIFF, params=params)
    assert r.status_code == 400


@_db
@pytest.mark.parametrize(
    "bad",
    [
        "20260230000000",  # impossible calendar date (Feb 30)
        "notadate",        # non-numeric
        "999999999999999", # 15 digits
        "2026",            # too short — must NOT be zero-padded into a real lookup
        "2026010203040",   # 13 digits
        "2026010203040x",  # 14 chars but a non-digit
    ],
)
def test_malformed_timestamp_is_400(fixture_client, bad):
    r = fixture_client.get(DIFF, params={"url": "example-archive.test/", "a": bad, "b": T2})
    assert r.status_code == 400
    assert r.json()["error"] == "invalid timestamp"


# --- DoS / non-disclosure regressions ------------------------------------------

@_db
def test_non_text_pair_does_not_read_any_body(ingested, fixture_client, monkeypatch):
    """The index MIME gate must reject a non-text pair BEFORE any WARC read — so a huge binary
    capture can't be replayed to exhaust memory just to be told "not text" (the HIGH-severity
    amplification fix). We prove it by making read_identity explode if called at all."""
    def _boom(*_a, **_k):  # pragma: no cover - must never run
        raise AssertionError("read_identity must not be called for a non-text pair")

    monkeypatch.setattr(textdiff_module, "read_identity", _boom)
    r = fixture_client.get(DIFF, params={"url": "example-archive.test/image.png", "a": T1, "b": T1})
    assert r.status_code == 200
    assert r.json()["text_diff_available"] is False


@_db
def test_oversized_text_capture_is_too_large_without_reading(edit_client, monkeypatch):
    """A text payload whose RECORDED length exceeds the budget is refused by the index size gate
    (no body read) and reported as too_large / frames-only, not diffed. Proven by shrinking the cap
    below the fixture body AND asserting read_identity is never called."""
    monkeypatch.setattr(textdiff_module, "_MAX_PAYLOAD_BYTES", 5)

    def _boom(*_a, **_k):  # pragma: no cover - must never run
        raise AssertionError("read_identity must not be called once the size gate trips")

    monkeypatch.setattr(textdiff_module, "read_identity", _boom)
    r = edit_client.get(
        DIFF,
        params={"url": "diff-example.test/doc.html", "a": "20260506070809", "b": "20260910111213"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["text_diff_available"] is True
    assert body["too_large"] is True
    assert body["changed"] is False
    assert body["segments"] == []


@_db
def test_oversized_record_is_too_large_without_reading(edit_client, monkeypatch):
    """The TRUE read bound is the compressed RECORD size (a record can be large even when its entity
    is small — megabytes of headers — and the payload length can be absent). Shrink that cap below
    the fixture record → too_large / frames-only, and read_identity is never called."""
    monkeypatch.setattr(textdiff_module, "_MAX_RECORD_BYTES", 5)

    def _boom(*_a, **_k):  # pragma: no cover - must never run
        raise AssertionError("read_identity must not be called once the record-size gate trips")

    monkeypatch.setattr(textdiff_module, "read_identity", _boom)
    r = edit_client.get(
        DIFF,
        params={"url": "diff-example.test/doc.html", "a": "20260506070809", "b": "20260910111213"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["text_diff_available"] is True and body["too_large"] is True
    assert body["segments"] == []


@_db
def test_dangling_revisit_is_indistinguishable_from_not_found(edit_client, session):
    """A published, public revisit whose original is absent (refers_to_capture_id is None) is
    unservable: read_identity would return None. The INDEX pre-gate must 404 it BEFORE the mime/size
    early-returns — never a 200 leaking its timestamps — so it's indistinguishable from absent."""
    from ia_foss_web.ids import new_ulid

    doc = (
        session.query(Capture)
        .filter(Capture.urlkey == surt("https://diff-example.test/doc.html"))
        .first()
    )
    dangling = Capture(
        capture_id=new_ulid(),
        urlkey=surt("https://diff-example.test/ghost.html"),
        original_url="https://diff-example.test/ghost.html",
        timestamp="20260101000000",
        orig_datetime=doc.orig_datetime,
        http_method="GET",
        status=None,
        mime=None,  # a dangling revisit carries no mime of its own
        record_type="revisit",
        refers_to_capture_id=None,  # ← the dangle
        warc_segment_id=doc.warc_segment_id,  # a real, published, readable record of its own
        warc_offset=doc.warc_offset,
        warc_record_length=doc.warc_record_length,
        web_collection_id=doc.web_collection_id,
        visibility="public",
        published=True,
    )
    session.add(dangling)
    session.commit()  # cleaned up by edit_client teardown (deletes all captures on the segment)
    r = edit_client.get(
        DIFF,
        params={"url": "diff-example.test/ghost.html", "a": "20260101000000", "b": "20260101000000"},
    )
    assert r.status_code == 404
    assert r.json()["error"] == "not in archive"


@_db
@pytest.mark.parametrize("vis", ["private", "unlisted"])
def test_non_public_capture_is_indistinguishable_from_not_found(edit_client, session, vis):
    """A capture flipped to private OR unlisted must resolve to a generic 404 — the anonymous gate
    admits only visibility=public, so neither is distinguishable from an absent capture (no oracle).
    Covers the real visibility column, not just an exclusion row."""
    session.query(Capture).filter(
        Capture.urlkey == surt("https://diff-example.test/doc.html")
    ).update({Capture.visibility: vis}, synchronize_session=False)
    session.commit()
    r = edit_client.get(
        DIFF,
        params={"url": "diff-example.test/doc.html", "a": "20260506070809", "b": "20260910111213"},
    )
    assert r.status_code == 404
    assert r.json()["error"] == "not in archive"
