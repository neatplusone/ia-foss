"""Pure unit tests for ``ia_foss_web.simhash`` (no DB).

Covers the content SimHash that drives the Wayback "Changes" grid: identity, small-edit vs
unrelated-document Hamming distance, the text/non-text mime gate, and the HTML text extractor.
Hashes are not hard-coded except for the identity invariant (distance 0); everything else asserts
*relationships* so the test stays robust to token-hashing details.
"""

from __future__ import annotations

import pytest

from ia_foss_web.simhash import (
    _MAX_DECODED_BYTES,
    content_simhash,
    decode_content_encoding,
    extract_text,
    hamming_hex,
    is_text_mime,
)

# A paragraph long enough that flipping a single token perturbs only a few of the 64 bits.
_PARA = (
    "the internet archive is a non profit digital library offering free universal access to "
    "books movies music and billions of archived web pages captured over many years for "
    "researchers historians and the general public who want to study how the web has changed"
)
_PARA_EDIT = _PARA.replace("historians", "journalists")
_OTHER = (
    "quarterly revenue guidance was revised upward after the manufacturing division reported "
    "record shipments of industrial turbines across three continents while raw material costs "
    "fell sharply and the board approved a dividend increase for shareholders this fiscal year"
)


def _h(text: str) -> str:
    sh = content_simhash(text.encode("utf-8"), "text/plain")
    assert sh is not None
    return sh


# --- hamming distance relationships -------------------------------------------

def test_identical_text_distance_zero():
    a = _h(_PARA)
    b = _h(_PARA)
    assert a == b
    assert hamming_hex(a, b) == 0


def test_small_edit_small_distance():
    d = hamming_hex(_h(_PARA), _h(_PARA_EDIT))
    assert 0 < d < 12, f"one-word edit should be a small change, got hamming={d}"


def test_unrelated_documents_large_distance():
    d = hamming_hex(_h(_PARA), _h(_OTHER))
    assert d > 18, f"unrelated documents should be far apart, got hamming={d}"


def test_edit_is_closer_than_unrelated():
    base = _h(_PARA)
    assert hamming_hex(base, _h(_PARA_EDIT)) < hamming_hex(base, _h(_OTHER))


# --- content_simhash return shape / mime gate ---------------------------------

@pytest.mark.parametrize("mime", ["text/html", "text/plain", "text/html; charset=utf-8"])
def test_content_simhash_text_is_16_hex(mime):
    sh = content_simhash(b"<p>Hello world, this is some readable content.</p>", mime)
    assert sh is not None
    assert len(sh) == 16
    assert sh == sh.lower()
    int(sh, 16)  # valid hex


def test_content_simhash_none_for_binary_mime():
    assert content_simhash(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64, "image/png") is None


@pytest.mark.parametrize("body", [b"", b"   ", b"\n\t  \r\n", b"<br>   <hr/>"])
def test_content_simhash_none_for_empty_or_whitespace(body):
    # No word tokens survive extraction → no meaningful fingerprint.
    assert content_simhash(body, "text/html") is None


# --- extract_text -------------------------------------------------------------

def test_extract_text_strips_script_style_and_tags_and_unescapes():
    html = (
        b"<html><head><style>.a{color:red}</style></head>"
        b"<body><script>var secret = 42;</script>"
        b"Hello &amp; <b>World</b> &lt;ok&gt;</body></html>"
    )
    text = extract_text(html)
    assert "hello" in text and "world" in text
    # entities unescaped: &amp;->&, and &lt;ok&gt; becomes literal <ok> (unescape runs AFTER
    # tag stripping, so it is not re-stripped as a tag).
    assert "&" in text
    assert "<ok>" in text
    # script/style *contents* gone
    assert "secret" not in text
    assert "42" not in text
    assert "color" not in text
    # output is lower-cased and tag-free
    assert "<b>" not in text and "<script>" not in text
    assert text == text.lower()


# --- is_text_mime -------------------------------------------------------------

@pytest.mark.parametrize(
    "mime",
    ["text/html", "text/html; charset=utf-8", "text/plain", "application/xhtml+xml"],
)
def test_is_text_mime_true(mime):
    assert is_text_mime(mime) is True


@pytest.mark.parametrize("mime", ["image/png", "application/octet-stream", None, ""])
def test_is_text_mime_false(mime):
    assert is_text_mime(mime) is False


# --- DoS: hostile markup must stay LINEAR (no quadratic regex backtracking at ingest) ---------

@pytest.mark.parametrize(
    "payload",
    [b"<" * 1_000_000, b"<a" * 500_000, b"<script>" * 200_000, b"<>" * 500_000],
)
def test_hostile_markup_is_linear(payload):
    """Crafted markup (e.g. megabytes of unclosed '<') must be fingerprinted in well under a
    second — the extractor is a single linear pass, not a backtracking regex. A regression here
    would hang ingest. Generous bound to stay CI-stable."""
    import time

    start = time.monotonic()
    result = content_simhash(payload, "text/html")
    assert time.monotonic() - start < 3.0
    # No word tokens in pure-punctuation markup → None (harmless), never an error/hang.
    assert result is None


# --- DoS: a hostile numeric entity must never raise / abort ingest ---------------------------

def test_overlong_numeric_entity_does_not_raise():
    """`&#<thousands of digits>;` would reach html.unescape -> int() and hit CPython's
    integer-string-conversion limit (ValueError), which — uncaught at the ingest call site —
    aborted the whole import. extract_text must neutralise it and still fingerprint the rest."""
    body = (b"<p>hello world this is real archived content worth fingerprinting</p>"
            b"&#" + b"9" * 5000 + b";")
    sh = content_simhash(body, "text/html")
    # The real words still produce a fingerprint; the bogus entity is dropped, not fatal.
    assert sh is not None
    assert len(sh) == 16


def test_overlong_hex_numeric_entity_does_not_raise():
    body = b"alpha beta gamma &#x" + b"a" * 5000 + b"; delta epsilon"
    assert content_simhash(body, "text/plain") is not None


def test_extract_text_drops_overlong_entity_but_keeps_words():
    out = extract_text(b"keep these words &#" + b"1" * 6000 + b"; and these too")
    assert "keep these words" in out
    assert "and these too" in out


def test_extract_text_decodes_valid_zero_padded_entities():
    """A VALID numeric ref must still decode even with leading zeros (counting raw digits, not
    significant magnitude, wrongly dropped these and corrupted tokens for the fingerprint AND the
    text diff). Leading zeros are stripped to a canonical short form before decoding."""
    # &#00000097; and &#x00000061; both denote 'a' → "cat" stays one token, not "c t".
    assert extract_text(b"c&#00000097;t") == "cat"
    assert extract_text(b"c&#x00000061;t") == "cat"
    # Even an absurdly zero-padded but in-range ref decodes (no overflow, value is just 97).
    assert extract_text(b"c&#" + b"0" * 6000 + b"97;t") == "cat"
    # Standard (unpadded) decimal + hex refs decode too.
    assert extract_text(b"&#104;&#105;") == "hi"


def test_extract_text_is_single_pass_no_double_decode():
    """Numeric sanitisation must not re-introduce a ref that html.unescape then decodes again:
    `&#38;` is `&`, and the result must stay literal `&#97;`, NOT become 'a'."""
    assert extract_text(b"&#38;#97;") == "&#97;"
    assert extract_text(b"&#38;amp;") == "&amp;"


def test_extract_text_maps_surrogate_ref_to_replacement_not_a_raw_surrogate():
    """A surrogate numeric ref must map to U+FFFD (stdlib), never a raw lone surrogate — the shared
    extractor also feeds the text-diff JSON encoder, which raises on a surrogate."""
    out = extract_text(b"x&#xD800;y")
    assert "\ud800" not in out
    assert "�" in out
    # And it must be JSON-encodable (the diff endpoint path) without raising.
    import json

    json.dumps(out)


def test_overlong_ref_replacement_cannot_synthesise_a_new_ref():
    """Dropping an overlong ref to the empty string could splice a leftover `&#` onto an adjacent
    digit run, re-forming an overlong ref that html.unescape feeds to int(). Replacing with U+FFFD
    keeps a boundary so no new numeric ref is synthesised, and the result stays fingerprintable."""
    body = b"alpha &#&#99999999;" + b"9" * 6000 + b"; omega"
    out = extract_text(body)
    # No surviving `&#<huge digits>;` ref in the extracted text, and the real words survive.
    assert "alpha" in out and "omega" in out
    assert content_simhash(body, "text/plain") is not None


def test_overlong_numeric_entity_without_semicolon_does_not_raise():
    """CPython accepts a numeric ref with no trailing ';', so the overlong case must be neutralised
    even unterminated (the regex makes ';' optional) — never reaching int() to raise."""
    body = b"real words here &#" + b"9" * 6000 + b" trailing words"
    sh = content_simhash(body, "text/plain")
    assert sh is not None


def test_content_simhash_never_raises_on_arbitrary_bytes():
    """The best-effort guard: whatever a hostile text/* payload contains, the fingerprint is at
    worst None — never an exception that would propagate into the ingest transaction."""
    for body in [b"\xff\xfe\x00\x01", b"&#;&#x;&amp", b"&#" + b"0" * 10000 + b";"]:
        assert content_simhash(body, "text/html") in (None,) or isinstance(
            content_simhash(body, "text/html"), str
        )


# --- Content-Encoding (gzip/deflate) decode for the fuzzy text path -----------
_MARKUP = (
    b"<html><head><style>b{}</style></head><body><p>the internet archive preserves "
    b"billions of archived web pages for researchers and the public</p></body></html>"
)


def _gzip(data: bytes) -> bytes:
    import gzip as _g

    return _g.compress(data)


def _zlib(data: bytes) -> bytes:
    import zlib as _z

    return _z.compress(data)


def _raw_deflate(data: bytes) -> bytes:
    import zlib as _z

    co = _z.compressobj(wbits=-15)
    return co.compress(data) + co.flush()


@pytest.mark.parametrize("enc", ["gzip", "x-gzip", "GZIP", "gzip, identity"])
def test_decode_content_encoding_gzip_roundtrips(enc):
    assert decode_content_encoding(_gzip(_MARKUP), enc) == _MARKUP


@pytest.mark.parametrize("packer", [_zlib, _raw_deflate])
def test_decode_content_encoding_deflate_roundtrips(packer):
    # Both zlib-wrapped and raw-deflate variants of "Content-Encoding: deflate" are seen in the wild.
    assert decode_content_encoding(packer(_MARKUP), "deflate") == _MARKUP


@pytest.mark.parametrize("enc", [None, "", "identity", "br", "unknown"])
def test_decode_content_encoding_passthrough_when_not_decodable(enc):
    assert decode_content_encoding(_MARKUP, enc) == _MARKUP


def test_decode_content_encoding_corrupt_stream_returns_input_unchanged():
    # Garbage that merely claims to be gzip must not raise and must leave the bytes for best-effort.
    junk = b"\x1f\x8b\x08\x00garbage-not-really-gzip"
    assert decode_content_encoding(junk, "gzip") == junk


def test_decode_content_encoding_is_bounded_against_a_bomb():
    # A tiny gzip that inflates far past the cap must be clipped to the fingerprint window, never
    # fully materialised.
    bomb = _gzip(b"A" * (_MAX_DECODED_BYTES * 4))
    out = decode_content_encoding(bomb, "gzip")
    assert 0 < len(out) <= _MAX_DECODED_BYTES


def test_extract_text_decodes_gzip_body():
    assert "internet archive" in extract_text(_gzip(_MARKUP), "gzip")
    # Without the encoding hint the compressed bytes yield no readable markup.
    assert "internet archive" not in extract_text(_gzip(_MARKUP))


def test_content_simhash_matches_decompressed_equivalent():
    # A gzip-stored page and its plain equivalent must fingerprint identically (distance 0), so the
    # Changes grid doesn't flag a spurious change just because one capture was stored compressed.
    gz = content_simhash(_gzip(_MARKUP), "text/html", "gzip")
    plain = content_simhash(_MARKUP, "text/html")
    assert gz is not None and plain is not None
    assert hamming_hex(gz, plain) == 0


def test_content_simhash_on_compressed_bytes_without_hint_differs():
    # Fingerprinting the raw compressed bytes (the pre-fix bug) gives a different, meaningless hash.
    wrong = content_simhash(_gzip(_MARKUP), "text/html")
    plain = content_simhash(_MARKUP, "text/html")
    if wrong is not None:  # compressed bytes may decode to too few tokens → None, which is also fine
        assert hamming_hex(wrong, plain) > 0
