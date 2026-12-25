"""Content SimHash for the Changes compare view (near-duplicate / change detection).

A 64-bit SimHash over a capture's readable text. Two captures of the *same* page differ by a small
Hamming distance; unrelated content differs by ~32 bits. Computed ONCE per distinct payload at
ingest (payloads dedup, so identical content is fingerprinted once) and stored on ``Payload``. The
Changes grid colours each capture by its Hamming distance from the previous capture ("variation")
or from a selected baseline ("distance"). It is a fuzzy fingerprint, never an identity — exact
identity is the SHA-1/SHA-256 payload digest.

Deliberately dependency-free and lossy: HTML is tag-stripped with regexes, not parsed. Work is
capped (``_MAX_TEXT_BYTES``) so a hostile/huge payload can't blow up ingest CPU.
"""

from __future__ import annotations

import hashlib
import html
import logging
import re
import zlib

logger = logging.getLogger(__name__)

# Only text-ish payloads get a simhash; binary (images, fonts, …) return None.
_MAX_TEXT_BYTES = 2_000_000  # fingerprint at most the first ~2 MB of markup (DoS guard)
_MAX_TOKENS = 200_000  # bound the simhash accumulation loop regardless of input (DoS guard)
# Cap decompressed output for the FUZZY text path (decompression-bomb guard): a gzip body is only
# ever decoded up to this many bytes, regardless of its compression ratio.
_MAX_DECODED_BYTES = _MAX_TEXT_BYTES
_WORD = re.compile(r"[a-z0-9]+")


def decode_content_encoding(body: bytes, content_encoding: str | None) -> bytes:
    """Best-effort, BOUNDED content-decoding for the FUZZY text path ONLY — NEVER for identity digests
    (those stay on the stored, encoding-preserved bytes, CONTRACT §1).

    Archived HTML is commonly stored with ``Content-Encoding: gzip`` (we preserve it for payload
    identity), so fingerprinting the raw bytes yields noise/NULL and makes the Changes grid + text
    diff meaningless. Here we transparently inflate gzip/deflate so the extractor sees real markup.
    Output is capped at ``_MAX_DECODED_BYTES`` via ``decompressobj.decompress(data, max_length)`` so a
    decompression bomb can never expand the PRODUCED output beyond the fingerprint window (verified
    against CPython's zlib module: inflation stops at the cap, the remainder is not buffered). Any
    unknown encoding (``br``, identity, …) or decode error returns the bytes unchanged.

    Best-effort by design (fuzzy fingerprint only, never identity — CONTRACT §1):
      * a TRUNCATED stream (ingest fingerprints only the first ~2 MB of a larger compressed body)
        yields whatever partial output inflated before the cut — we accept that, or the raw bytes if
        nothing inflated;
      * only the FIRST gzip member and the FIRST stacked encoding are decoded — multi-member / stacked
        ``Content-Encoding`` (vanishingly rare for archived HTML) may fingerprint on partial text.
    These degrade fuzzy accuracy, never correctness of the stored bytes or the identity digests."""
    if not content_encoding:
        return body
    enc = content_encoding.split(",", 1)[0].strip().lower()
    if enc not in ("gzip", "x-gzip", "deflate"):
        return body  # br / identity / unknown → leave as-is (best-effort)
    # wbits=47 auto-detects a gzip or zlib header; raw deflate (no header) falls back to -15.
    for wbits in (47, -15):
        try:
            out = zlib.decompressobj(wbits).decompress(body, _MAX_DECODED_BYTES)
        except (zlib.error, OSError):
            out = b""
        if out:
            return out
    return body

# Every numeric character reference, decimal (`&#NN;`) or hex (`&#xNN;`), with the trailing `;`
# OPTIONAL (CPython's html.unescape, like browsers, accepts a missing semicolon). We do NOT decode
# these ourselves — we only SANITISE their magnitude, then let a single html.unescape pass do all the
# actual decoding (so the stdlib's exact single-pass semantics and its NUL/C1/surrogate→U+FFFD
# mappings are preserved, and no surrogate char is ever emitted into the shared text extractor). The
# hazard html.unescape has on its own: a hostile payload can pack thousands of digits into one ref,
# which it feeds to int(), and CPython's integer-string-conversion limit then raises ValueError and
# aborts the whole ingest. So we rewrite each numeric ref to a canonical SHORT form (leading zeros
# stripped) — `&#00000097;` → `&#97;` → 'a' — and DROP any whose significant-digit count exceeds a
# valid Unicode scalar (≤7 decimal / ≤6 hex); html.unescape then maps genuinely out-of-range-but-
# short values (e.g. `&#9999999;`) to U+FFFD itself.
_NUMERIC_ENTITY = re.compile(r"&#(x[0-9a-f]+|[0-9]+);?", re.IGNORECASE)


def _sanitise_numeric_entity(m: re.Match[str]) -> str:
    token = m.group(1)  # 'x1A2b' (hex) or '0097' (decimal)
    hexmode = token[0] in "xX"
    sig = (token[1:] if hexmode else token).lstrip("0") or "0"
    if len(sig) > (6 if hexmode else 7):
        # More digits than any Unicode scalar needs → an invalid ref. Replace with U+FFFD (the
        # stdlib's own out-of-range mapping), NEVER the empty string: deleting it could splice a
        # leftover `&#` fragment onto an adjacent digit run and synthesise a NEW overlong ref that
        # html.unescape would then feed to int(). A boundary char prevents that.
        return "�"
    return f"&#x{sig};" if hexmode else f"&#{sig};"


def is_text_mime(mime: str | None) -> bool:
    """True for content we can meaningfully fingerprint as text."""
    if not mime:
        return False
    m = mime.split(";", 1)[0].strip().lower()
    return m.startswith("text/") or m in ("application/xhtml+xml", "application/xml")


def extract_text(body: bytes, content_encoding: str | None = None) -> str:
    """Readable, lower-cased text from a (possibly HTML, possibly Content-Encoded) body —
    <script>/<style> bodies and tags removed, entities unescaped. Best-effort and lossy; good enough
    for a fuzzy fingerprint.

    When ``content_encoding`` names a known compression (gzip/deflate), the body is transparently and
    BOUNDEDLY inflated first (:func:`decode_content_encoding`) so a gzip-stored page is fingerprinted
    on its real markup, not the compressed bytes. A single LINEAR pass using ``str.find`` (never a
    backtracking regex), so hostile markup — e.g. megabytes of unclosed ``<`` — can't cause quadratic
    blow-up at ingest. ``i`` only advances, and each byte is scanned a bounded number of times, so the
    work is O(len)."""
    body = decode_content_encoding(body, content_encoding)
    text = body[:_MAX_TEXT_BYTES].decode("utf-8", errors="replace").lower()
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        lt = text.find("<", i)
        if lt == -1:
            out.append(text[i:])
            break
        out.append(text[i:lt])
        out.append(" ")
        gt = text.find(">", lt + 1)
        if gt == -1:
            break  # unterminated final tag → drop the remainder
        tag = text[lt + 1 : gt].lstrip()
        i = gt + 1
        if tag.startswith("script") or tag.startswith("style"):
            # Skip the element BODY to the matching close tag (its text isn't page content).
            name = "script" if tag.startswith("script") else "style"
            close = text.find("</" + name, i)
            i = close if close != -1 else n
    # Sanitise numeric-ref MAGNITUDE only (overlong → dropped, zero-padding → canonical short), then
    # let ONE html.unescape pass do all the decoding — preserving the stdlib's single-pass semantics
    # and its NUL/C1/surrogate→U+FFFD mappings (no raw surrogate ever reaches the shared extractor).
    safe = _NUMERIC_ENTITY.sub(_sanitise_numeric_entity, "".join(out))
    try:
        return html.unescape(safe)
    except (ValueError, OverflowError):
        # Belt-and-braces: with magnitudes bounded this should not fire, but a fingerprint must
        # tolerate any residual entity pathology rather than raise.
        return safe


def simhash64(tokens: list[str]) -> int:
    """Charikar SimHash of the token multiset → an unsigned 64-bit int (0 for no tokens)."""
    if not tokens:
        return 0
    bits = [0] * 64
    for tok in tokens:
        h = int.from_bytes(hashlib.blake2b(tok.encode("utf-8"), digest_size=8).digest(), "big")
        for i in range(64):
            bits[i] += 1 if (h >> i) & 1 else -1
    out = 0
    for i in range(64):
        if bits[i] > 0:
            out |= 1 << i
    return out


def content_simhash(body: bytes, mime: str | None, content_encoding: str | None = None) -> str | None:
    """16-char hex 64-bit SimHash of the body's text, or ``None`` for non-text / empty content.

    ``content_encoding`` (the archived ``Content-Encoding``) is passed through to
    :func:`extract_text` so a gzip/deflate-stored page is fingerprinted on its real markup, not the
    compressed bytes. Hex (not a JSON number) because a 64-bit value loses precision as a JS number;
    the client parses the hex into a BigInt for Hamming distance.

    Best-effort by contract: the fingerprint is an optional grid convenience, NEVER load-bearing, so
    ANY failure here returns ``None`` (the capture is still ingested) rather than propagating and
    aborting the whole import transaction. extract_text already neutralises the one known crash
    vector (overlong numeric entities); this guard is the belt-and-braces backstop for anything
    else a hostile payload might trigger in the decode/extract/hash path."""
    if not is_text_mime(mime):
        return None
    try:
        tokens = _WORD.findall(extract_text(body, content_encoding))
        if not tokens:
            return None
        return f"{simhash64(tokens[:_MAX_TOKENS]):016x}"
    except Exception:  # noqa: BLE001 — a fingerprint must never break ingest.
        logger.warning("content_simhash failed for a %s payload; storing NULL", mime, exc_info=True)
        return None


def hamming_hex(a: str, b: str) -> int:
    """Hamming distance (0..64) between two 16-hex simhashes."""
    return bin(int(a, 16) ^ int(b, 16)).count("1")
