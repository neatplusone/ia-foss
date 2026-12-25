"""DB-backed tests for the internal pywb-facing CDX feed ``/internal/cdx`` (A-S2).

This endpoint feeds pywb's ``RemoteIndexSource`` and is the public-ingress boundary for replay,
so the binding security contract (addendum R1) is tested hard here:

* **public-only**: ``published`` + ``visibility='public'`` + ``published``-storage rows ONLY, and
  that filter is applied **before** nearest selection / pagination on every lookup;
* **shape**: CDXJ lines pywb's ``CDXObject`` parses, always carrying ``offset`` + ``filename``;
* **nearest**: ``closest`` orders by true epoch distance (same rule as ``resolve_capture``);
* **byte-resolver safety**: every emitted ``filename`` is a safe basename.

Requires a ``*_test`` DB (see conftest). Parses CDXJ by hand so the app suite stays independent
of pywb (pywb lives in the throwaway spike venv, not the app venv).
"""

from __future__ import annotations

import datetime as _dt
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from surt import surt

from ia_foss_web.app import app
from ia_foss_web.cdx import (
    CdxQuery,
    _closest_window,
    _safe_warc_filename,
    count_public_captures,
    run_cdx,
    run_internal_cdx,
)
from ia_foss_web.config import settings
from ia_foss_web.ids import new_ulid
from ia_foss_web.models import Capture, Exclusion, StorageObject

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "synth"
BASE = "https://example-archive.test"
T1 = "20260102030405"
T2 = "20260304050607"


@pytest.fixture
def client() -> TestClient:
    return TestClient(app)


def _parse_cdxj(text: str) -> list[dict]:
    """Parse ``urlkey timestamp {json}`` CDXJ lines the way pywb's CDXObject does."""
    out: list[dict] = []
    for line in text.splitlines():
        if not line.strip():
            continue
        uk, ts, rest = line.split(" ", 2)
        obj = json.loads(rest)
        obj["urlkey"] = uk
        obj["timestamp"] = ts
        out.append(obj)
    return out


def _get(client: TestClient, **params: str) -> list[dict]:
    resp = client.get("/internal/cdx", params=params)
    assert resp.status_code == 200
    return _parse_cdxj(resp.text)


# --- shape: CDXJ parseable, offset+filename always present --------------------

def test_shape_prefix_returns_all_seven_with_offset_filename(ingested, client):
    rows = _get(client, url=f"{BASE}/*")
    assert len(rows) == 7
    for r in rows:
        # pywb needs these to range-read bytes; they must be present and non-placeholder.
        assert "offset" in r and r["offset"] != "-"
        assert "filename" in r and r["filename"] != "-"
        assert r["filename"] == "synthetic.warc.gz"
        assert "digest" in r and "length" in r
        assert not r["digest"].startswith("sha1:")  # bare base32, as pywb/golden expect


def test_revisit_row_has_warc_revisit_mime_and_no_status(ingested, client):
    rows = _get(client, url=f"{BASE}/")  # exact: the T1 original + the T2 revisit
    by_ts = {r["timestamp"]: r for r in rows}
    assert set(by_ts) == {T1, T2}
    assert by_ts[T1]["mime"] == "text/html"
    assert by_ts[T1]["status"] == "200"
    assert by_ts[T2]["mime"] == "warc/revisit"
    assert "status" not in by_ts[T2]  # warc/revisit carries no HTTP status (CONTRACT §4)
    # The revisit row points at its OWN record bytes (pywb loads it to find WARC-Refers-To-*).
    assert by_ts[T2]["offset"] == "2494" and by_ts[T2]["filename"] == "synthetic.warc.gz"


def test_a_repeat_with_no_headers_of_its_own_is_handed_out_as_its_original(ingested, client, session):
    """A site import's repeats hold a status line and nothing else. Replayed with their own
    (empty) headers they went out untyped, and the browser refused the style sheet."""
    import hashlib

    def bare(status: int) -> str:
        return "sha256:" + hashlib.sha256(f"HTTP/1.1 {status} OK\r\n\r\n".encode()).hexdigest()

    def listed() -> dict:
        return {r["timestamp"]: r for r in _get(client, url=f"{BASE}/")}

    rows = listed()
    first = rows[T1]
    repeat = session.query(Capture).filter(Capture.timestamp == T2, Capture.record_type == "revisit").one()
    original = session.get(Capture, repeat.refers_to_capture_id)
    was, shown = repeat.response_headers_digest, original.visibility
    try:
        repeat.response_headers_digest = bare(200)
        session.commit()
        now = listed()
        assert now[T2]["mime"] == "text/html" and now[T2]["status"] == "200"
        assert (now[T2]["offset"], now[T2]["length"], now[T2]["filename"]) == (
            first["offset"], first["length"], first["filename"],
        )
        assert now[T2]["url"] == rows[T2]["url"]  # its address and moment stay its own
        assert now[T1] == first

        # A repeat that answered differently (a redirect, say) keeps its own record.
        repeat.response_headers_digest = bare(301)
        session.commit()
        assert listed()[T2]["mime"] == "warc/revisit"

        # And so does one whose original may not be shown.
        repeat.response_headers_digest = bare(200)
        original.visibility = "private"
        session.commit()
        assert listed().get(T2, {"mime": "warc/revisit"})["mime"] == "warc/revisit"
    finally:  # the ingested fixture is shared by the whole run
        repeat.response_headers_digest = was
        original.visibility = shown
        session.commit()


# --- R1: public-only, applied BEFORE nearest/pagination -----------------------

def test_private_capture_disappears(ingested, client, session):
    key = surt(f"{BASE}/page2.html")
    cap = session.query(Capture).filter(Capture.urlkey == key).first()
    assert cap is not None
    saved = cap.visibility
    cap.visibility = "private"
    session.commit()
    try:
        rows = _get(client, url=f"{BASE}/page2.html")
        assert rows == []  # invisible to the anonymous pywb ingress (R1)
        # and it is gone from the site-wide listing too (filter is before selection)
        all_rows = _get(client, url=f"{BASE}/*")
        assert all(r["urlkey"] != key for r in all_rows)
        assert len(all_rows) == 6
    finally:
        cap.visibility = saved
        session.commit()


def test_unlisted_capture_disappears(ingested, client, session):
    key = surt(f"{BASE}/style.css")
    cap = session.query(Capture).filter(Capture.urlkey == key).first()
    saved = cap.visibility
    cap.visibility = "unlisted"
    session.commit()
    try:
        assert _get(client, url=f"{BASE}/style.css") == []
    finally:
        cap.visibility = saved
        session.commit()


def test_unpublished_storage_disappears(ingested, client, session):
    """A published capture whose WARC segment is only sealed/open must NOT be emitted —
    pywb would otherwise range-read unpublished bytes (R1, CONTRACT §8.4)."""
    segs = session.query(StorageObject).all()
    saved = {s.id: s.status for s in segs}
    for s in segs:
        s.status = "sealed"
    session.commit()
    try:
        assert _get(client, url=f"{BASE}/*") == []
    finally:
        for s in session.query(StorageObject).all():
            s.status = saved.get(s.id, "published")
        session.commit()


def test_exclusion_applied_before_selection(ingested, client, session):
    key = surt(f"{BASE}/image.png")
    exc = Exclusion(id=new_ulid(), type="surt_exact", target=key, reason="test")
    session.add(exc)
    session.commit()
    try:
        assert _get(client, url=f"{BASE}/image.png") == []
        all_rows = _get(client, url=f"{BASE}/*")
        assert all(r["urlkey"] != key for r in all_rows)
    finally:
        session.delete(session.get(Exclusion, exc.id))
        session.commit()


def test_run_cdx_published_storage_flag_excludes_null_segment(ingested, session):
    """Unit check of the join the internal source relies on: require_published_storage drops a
    capture with no (NULL) published segment, while the public projection keeps it."""
    cap = Capture(
        capture_id=new_ulid(),
        urlkey=surt(f"{BASE}/no-seg.html"),
        original_url=f"{BASE}/no-seg.html",
        timestamp="20260105000000",
        orig_datetime=_dt.datetime(2026, 1, 5, tzinfo=_dt.UTC),
        status=200,
        mime="text/html",
        record_type="response",
        web_collection_id=session.query(Capture).first().web_collection_id,
        visibility="public",
        published=True,
    )  # no warc_segment_id → NULL segment
    session.add(cap)
    session.commit()
    try:
        q = CdxQuery(url=f"{BASE}/no-seg.html")
        assert len(run_cdx(session, q, anonymous=True)) == 1  # public projection keeps it
        assert run_cdx(session, q, anonymous=True, require_published_storage=True) == []
        assert run_internal_cdx(session, q) == []
    finally:
        session.delete(session.get(Capture, cap.capture_id))
        session.commit()


# --- nearest ordering (what pywb's cdx_sort_closest consumes) -----------------

def test_candidates_ascending_by_timestamp(ingested, client):
    rows = _get(client, url=f"{BASE}/")
    assert [r["timestamp"] for r in rows] == [T1, T2]  # ascending → pywb sorted_input fast-path


def test_closest_window_picks_nearest_under_limit(ingested, client):
    # Feb 1 is nearer to Jan 2 (T1) than Mar 4 (T2); limit=1 must keep exactly T1.
    rows = _get(client, url=f"{BASE}/", closest="20260201000000", limit="1")
    assert [r["timestamp"] for r in rows] == [T1]


def test_closest_without_limit_returns_full_set_ascending(ingested, client):
    rows = _get(client, url=f"{BASE}/", closest="20260201000000")
    assert [r["timestamp"] for r in rows] == [T1, T2]


def test_invalid_closest_is_ignored(ingested, client):
    # Feb 30 is impossible; the endpoint drops it and returns the full ascending set (no 500).
    rows = _get(client, url=f"{BASE}/", closest="20260230000000")
    assert [r["timestamp"] for r in rows] == [T1, T2]


def test_closest_window_unit_tie_breaks_earlier():
    rows = [
        {"urlkey": "k", "timestamp": "20260101000000"},
        {"urlkey": "k", "timestamp": "20260103000000"},
    ]
    # target exactly between the two → equal distance → earlier timestamp wins (limit 1).
    picked = _closest_window(rows, "20260102000000", 1)
    assert [r["timestamp"] for r in picked] == ["20260101000000"]


# --- byte-resolver safety (R1): filename is a STRICT-allowlist basename -------

def test_all_emitted_filenames_are_safe_basenames(ingested, client):
    for r in _get(client, url=f"{BASE}/*"):
        assert _safe_warc_filename(r["filename"])


@pytest.mark.parametrize(
    "bad",
    [
        None, "", "-", ".", "..",
        # path separators / traversal / NUL
        "a/b.warc.gz", "/etc/passwd", "a\\b", "..\\x", "x\x00y",
        # glob metacharacters — pywb's PrefixResolver glob.glob()s these and could match a
        # DIFFERENT (private/unpublished) WARC, so they MUST be rejected, never rewritten.
        "*", "*.warc.gz", "*[a-z].warc.gz", "*private.warc.gz", "a*b.warc.gz",
        "?", "a?.warc.gz", "[abc]", "[a-z].warc.gz", "a[0].warc.gz",
        # leading dot / dash / whitespace
        ".hidden.warc.gz", "-flag.warc.gz", " lead.warc.gz", "tab\t.warc.gz",
    ],
)
def test_safe_warc_filename_rejects_unsafe(bad):
    assert _safe_warc_filename(bad) is False


@pytest.mark.parametrize(
    "good",
    [
        "synthetic.warc.gz",
        "collection-20260102030405-00000.warc.gz",
        "web_2026_11_ABCDEF0123456789.warc.gz",
        "a",
        "0.warc.gz",
    ],
)
def test_safe_warc_filename_accepts_basename(good):
    assert _safe_warc_filename(good) is True


def test_unsafe_filename_does_not_consume_limit_slot(ingested, client, session):
    """#3: an unsafe-filename row is dropped BEFORE collapse/offset/limit, so it cannot eat a
    ``limit`` slot and hide a following valid row (internal feed only)."""
    coll_id = session.query(Capture).first().web_collection_id
    bad_seg = StorageObject(id=new_ulid(), storage_key="*evil.warc.gz", status="published")
    good_seg = StorageObject(id=new_ulid(), storage_key="good-20260102.warc.gz", status="published")
    session.add_all([bad_seg, good_seg])
    session.flush()
    url = f"{BASE}/paginated.html"
    key = surt(url)

    def _cap(ts, day, seg):
        return Capture(
            capture_id=new_ulid(), urlkey=key, original_url=url, timestamp=ts,
            orig_datetime=_dt.datetime(2026, 1, day, tzinfo=_dt.UTC), status=200, mime="text/html",
            record_type="response", warc_segment_id=seg.id, warc_offset=0, warc_record_length=10,
            web_collection_id=coll_id, visibility="public", published=True,
        )

    # The EARLIER capture (sorts first) has the UNSAFE filename; the later one is valid.
    bad_cap = _cap("20260101000000", 1, bad_seg)
    good_cap = _cap("20260102000000", 2, good_seg)
    session.add_all([bad_cap, good_cap])
    session.commit()
    try:
        rows = _get(client, url=url, limit="1")
        assert len(rows) == 1  # the valid row survived limit=1
        assert rows[0]["timestamp"] == "20260102000000"
        assert rows[0]["filename"] == "good-20260102.warc.gz"
    finally:
        for c in (bad_cap, good_cap):
            obj = session.get(Capture, c.capture_id)
            if obj is not None:
                session.delete(obj)
        for s in (bad_seg, good_seg):
            obj = session.get(StorageObject, s.id)
            if obj is not None:
                session.delete(obj)
        session.commit()


def test_public_capture_count_leaves_out_private_and_hidden(ingested, client, session):
    """The count under the home page's Web tile: only what a visitor could find."""
    import ia_foss_web.app as app_module

    base = count_public_captures(session)
    assert base == session.query(Capture).filter(
        Capture.published.is_(True), Capture.visibility == "public"
    ).count()
    assert base > 0
    private_key = surt(f"{BASE}/page2.html")
    cap = session.query(Capture).filter(Capture.urlkey == private_key).first()
    hidden_key = surt(f"{BASE}/image.png")
    hidden = session.query(Capture).filter(
        Capture.urlkey == hidden_key, Capture.visibility == "public"
    ).count()
    assert hidden > 0
    saved = cap.visibility
    cap.visibility = "private"
    exc = Exclusion(id=new_ulid(), type="surt_exact", target=hidden_key, reason="test")
    session.add(exc)
    session.commit()
    try:
        assert count_public_captures(session) == base - 1 - hidden
        app_module._capture_count = None
        res = client.get("/internal/capture-count")
        assert res.status_code == 200
        assert res.json() == {"captures": base - 1 - hidden}
    finally:
        app_module._capture_count = None
        cap.visibility = saved
        session.delete(session.get(Exclusion, exc.id))
        session.commit()
