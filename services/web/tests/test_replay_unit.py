"""Pure-unit tests for replay helpers — no DB, no WARC.

Covers the cases the deterministic golden fixture cannot express: query-bearing targets and
encoded delimiters (R4), Content-Encoding preservation on the response (R2), download-filename
sanitization, timestamp nearest-match math, and the public-mode fail-closed guard (R1).
"""

from __future__ import annotations

import pytest
from warcio.statusandheaders import StatusAndHeaders

from ia_foss_web.config import Settings, validate_public_origins
from ia_foss_web.replay import (
    IdentityResponse,
    _extract_meta,
    _pad_ts14,
    _ts14_to_epoch,
    build_identity_headers,
    parse_head,
    reconstruct_target,
    sanitize_filename,
    valid_timestamp,
)


# --- parse_head ---------------------------------------------------------------
def test_parse_head_bare_and_modifier():
    assert parse_head("20260102030405") == ("20260102030405", "")
    assert parse_head("20260102030405id_") == ("20260102030405", "id_")
    assert parse_head("2026id_") == ("2026", "id_")
    assert parse_head("*") == ("*", "")
    assert parse_head("cdx") is None
    assert parse_head("20260102xx") is None


# --- reconstruct_target (R4) --------------------------------------------------
def test_reconstruct_target_schemeless_defaults_https():
    t = reconstruct_target("/web/20260102030405id_/example-archive.test/page2.html", "")
    assert t == "https://example-archive.test/page2.html"


def test_reconstruct_target_preserves_scheme():
    t = reconstruct_target("/web/20260102030405id_/https://example-archive.test/", "")
    assert t == "https://example-archive.test/"


def test_reconstruct_target_appends_raw_query_and_repeats():
    # The query string is part of the archived URL and must survive, repeats included.
    t = reconstruct_target("/web/20260102030405id_/example.test/search", "q=one&q=two&lang=en")
    assert t == "https://example.test/search?q=one&q=two&lang=en"


def test_reconstruct_target_keeps_encoded_delimiters():
    # %2F must not be pre-decoded into a path separator (would change the lookup key).
    t = reconstruct_target("/web/20260102030405id_/example.test/a%2Fb", "x=%26y")
    assert t == "https://example.test/a%2Fb?x=%26y"


def test_reconstruct_target_empty():
    assert reconstruct_target("/web/20260102030405id_/", "") == ""


# --- sanitize_filename --------------------------------------------------------
def test_sanitize_filename_last_segment():
    assert sanitize_filename("https://example.test/dir/file.html", "20260102030405") == "file.html"


def test_sanitize_filename_strips_injection_and_falls_back():
    assert sanitize_filename('https://example.test/a"b;c', "20260102030405") == "abc"
    # Root URL → the host is a reasonable last segment.
    assert sanitize_filename("https://example.test/", "20260102030405") == "example.test"
    # A segment that sanitizes to empty → timestamped fallback (no empty filename).
    assert sanitize_filename('https://example.test/";', "20260102030405") == "20260102030405.bin"


# --- build_identity_headers (R2: Content-Encoding preserved) ------------------
def test_identity_headers_preserve_content_encoding_and_location():
    resp = IdentityResponse(
        status=301,
        content_type="text/html",
        location="https://example.test/",
        content_encoding="gzip",
        body=b"compressed",
        target_url="https://example.test/old.html",
    )
    h = build_identity_headers(resp, "20260102030405")
    assert h["Content-Encoding"] == "gzip"  # preserved so the client can decode
    # the archived redirect target is reported, never acted on by the visitor's browser
    assert "Location" not in h
    assert h["X-Archive-Orig-Location"] == "https://example.test/"
    assert h["Cache-Control"] == "private, no-store"
    assert h["Content-Disposition"] == 'attachment; filename="old.html"'
    assert h["X-Content-Type-Options"] == "nosniff"
    assert h["Content-Security-Policy"] == "default-src 'none'; sandbox; frame-ancestors 'none'"
    assert "Content-Length" not in h  # derived from the emitted body by the HTTP layer


def test_identity_headers_omit_absent_optional():
    resp = IdentityResponse(200, "image/png", None, None, b"\x89PNG", "https://example.test/i.png")
    h = build_identity_headers(resp, "20260102030405")
    assert "Content-Encoding" not in h
    assert "Location" not in h


# --- timestamps ---------------------------------------------------------------
def test_pad_ts14_floors_to_valid_instant():
    assert _pad_ts14("2026") == "20260101000000"
    assert _pad_ts14("202602") == "20260201000000"
    assert _pad_ts14("20260102030405") == "20260102030405"


def test_ts14_to_epoch_is_utc():
    import datetime as dt

    assert _ts14_to_epoch("20260102030405") == int(
        dt.datetime(2026, 1, 2, 3, 4, 5, tzinfo=dt.UTC).timestamp()
    )


# --- valid_timestamp (R2-02: impossible dates rejected before query) ----------
def test_valid_timestamp():
    assert valid_timestamp("20260102030405")
    assert valid_timestamp("2026")  # partial floors to a real instant
    assert not valid_timestamp("20260230000000")  # Feb 30
    assert not valid_timestamp("00000101000000")  # year 0
    assert not valid_timestamp("20261301000000")  # month 13


# --- _extract_meta (R2-03: full Content-Type preserved) -----------------------
def test_extract_meta_preserves_charset():
    sh = StatusAndHeaders(
        "200 OK", [("Content-Type", "text/html; charset=windows-1252")], protocol="HTTP/1.1"
    )
    status, ct, loc, ce = _extract_meta(sh)
    assert status == 200
    assert ct == "text/html; charset=windows-1252"  # charset NOT truncated


def test_extract_meta_preserves_multipart_boundary():
    sh = StatusAndHeaders(
        "200 OK", [("Content-Type", 'multipart/mixed; boundary="abc123"')], protocol="HTTP/1.1"
    )
    _, ct, _, _ = _extract_meta(sh)
    assert ct == 'multipart/mixed; boundary="abc123"'


def test_extract_meta_none_headers():
    assert _extract_meta(None) == (None, None, None, None)


# --- filenames (R2-04: non-Latin name cannot break header serialization) ------
def test_build_headers_non_latin_filename_is_latin1_safe():
    resp = IdentityResponse(200, "text/html", None, None, b"x", "https://example.test/报告.html")
    h = build_identity_headers(resp, "20260102030405")
    cd = h["Content-Disposition"]
    cd.encode("latin-1")  # MUST NOT raise (Starlette serializes headers as Latin-1)
    assert "filename*=UTF-8''" in cd
    assert "%E6" in cd  # percent-encoded CJK present for the real name
    # The full Content-Type is set explicitly so no charset is appended downstream.
    assert h["Content-Type"] == "text/html"


# --- public-mode fail-closed guard (R1 / R2-01) -------------------------------
# Public mode now BOOTS with three distinct HTTPS origins, but still fails closed when
# the origins are absent/misconfigured. Here no origins are set, so both switches raise.
# Full origin matrix lives in tests/test_config_public.py.
def test_validate_public_origins_refuses_service_flag():
    with pytest.raises(RuntimeError, match="unset"):
        validate_public_origins(Settings(public_mode=True))


def test_validate_public_origins_refuses_ia_mode_public():
    # The deployment-wide switch (IA_MODE=public) must also trigger enforcement (R2-01).
    with pytest.raises(RuntimeError, match="unset"):
        validate_public_origins(Settings(ia_mode="public"))


def test_validate_public_origins_allows_self_host():
    validate_public_origins(Settings(public_mode=False, ia_mode=None))  # no raise
    validate_public_origins(Settings(ia_mode="selfhost"))  # non-public value is fine
