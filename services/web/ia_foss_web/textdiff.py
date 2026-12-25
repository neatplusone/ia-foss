"""Server-computed text diff between two captures of one URL (Changes compare, slice C3).

Backs the public, read-only ``GET /web/diff-text`` endpoint. archive.org's diff view injects
yellow/blue highlight markup INLINE into the replayed pages; our replay frames are A-S4 sandboxed
(no ``allow-same-origin``, zero cross-frame JS — see ``apps/web/app/components/ReplayFrame.tsx``), so
we CANNOT reach into the replayed DOM. Instead this module computes the text diff **server-side, in
our own trusted chrome** and the frontend renders removed (yellow) / added (blue) segments in a panel
beside the two replay frames.

Isolation / honesty (mirrors ``replay.py``):

* **Public-only resolution.** Each capture is resolved with :func:`replay.resolve_capture`
  (``anonymous=True``) and read with :func:`replay.read_identity` — the SAME published + public +
  published-storage gate replay uses. A private / unlisted / unpublished / absent capture, and a
  dangling revisit, are all **indistinguishable from not-found** (honest 404) — existence is never
  leaked. Revisits resolve to their original payload exactly as replay/CDX do.
* **Text extraction** reuses the C1 extractor (:func:`simhash.extract_text` /
  :func:`simhash.is_text_mime`) verbatim — the same linear single-pass tag stripper with the
  ``_MAX_TEXT_BYTES`` byte cap. It lower-cases, so the diff is case-insensitive (a fuzzy "what
  changed" view, not a byte diff), and it reads the entity body with its Content-Encoding PRESERVED
  (gzip stays gzipped), exactly as C1 fingerprints it — we deliberately do NOT decode content-encoding
  here (decoding would open a decompression-bomb DoS vector that the byte cap alone would not bound).

**DoS caps (the security crux).** This is a public, unauthenticated endpoint that reads TWO payloads
per request, so the work is bounded on THREE axes, two of them BEFORE any byte is materialized:

* **Index pre-gate (no body read).** :func:`_index_facts` decides servability + size from the INDEX.
  A non-servable capture (dangling/unpublished-origin revisit, unreadable record) 404s indistinguishably
  from absent; a non-text capture is rejected without touching the WARC store; and the read is bounded
  by the compressed RECORD size ``_MAX_RECORD_BYTES`` (fail-closed on unknown length) and the entity
  size ``_MAX_PAYLOAD_BYTES`` — so neither a huge binary, a huge-header record, nor a huge text capture
  can be replayed to exhaust memory, and a body is never materialized just to reject or cap it.
* **Extractor byte cap.** :func:`simhash.extract_text` caps the materialized body at
  ``_MAX_TEXT_BYTES`` before tokenizing. (``_MAX_PAYLOAD_BYTES`` is pinned to it, so a kept body
  never byte-clips — a kept diff always covers the FULL captured text.)
* **difflib token cap.** :func:`compute_text_diff` caps the token sequences fed to the O(n·m)
  ``difflib.SequenceMatcher`` at ``_MAX_DIFF_TOKENS`` per side, flagging ``truncated`` when it clips;
  ``autojunk`` stays enabled (difflib's own quadratic-blowup guard for repetitive input).

**Documented residual (store-trust boundary, shared with replay).** ``_MAX_RECORD_BYTES`` bounds the
COMPRESSED bytes pulled off disk, but :func:`replay.read_identity` then decompresses the WARC-container
gzip member, which a hostile hand-crafted WARC could expand far beyond that (a gzip bomb). Reaching
this needs a malicious WARC already in the operator-curated, read-only, content-addressed store — it
is NOT reachable through this endpoint's query params over normally-ingested WARCs (whose records
decompress to ≈ entity + headers, with the text we actually read capped at ``_MAX_PAYLOAD_BYTES``).
The same unbounded decompression exists on the committed replay read path; bounding it belongs in a
dedicated slice that adds a size-limited WARC read shared by replay + this endpoint, not here.
"""

from __future__ import annotations

import difflib
from dataclasses import dataclass, field

from sqlalchemy.orm import Session

from .models import Capture, Payload
from .replay import read_identity, resolve_capture
from .simhash import _MAX_TEXT_BYTES, extract_text, is_text_mime
from .warcstore import WarcStore

# Cap the token sequences handed to difflib.SequenceMatcher (O(n·m)) so two large captures can't
# blow up CPU. Tokens are whitespace-split words of the already byte-capped extracted text, so the
# real ceiling is min(words in the first _MAX_TEXT_BYTES, _MAX_DIFF_TOKENS). Chosen so the worst
# case completes in well under a second (see tests/test_textdiff.py::test_large_inputs_are_bounded).
_MAX_DIFF_TOKENS = 4000

# Refuse to MATERIALIZE a payload larger than this (bytes). This endpoint is public + unauthenticated
# and reads TWO bodies per request, so we bound memory using the INDEX (Payload.length) BEFORE any
# WARC read — never pulling a whole body into memory just to cap or reject it. Pinned to the
# extractor's own byte cap: a body at/under this never byte-clips in extract_text, so a kept diff is
# always of the FULL captured text (over it → an honest ``too_large``, frames-only).
_MAX_PAYLOAD_BYTES = _MAX_TEXT_BYTES

# Hard ceiling on the actual bytes a read pulls off disk: the compressed WARC RECORD(s)
# (``warc_record_length``) that ``read_identity`` materializes — the matched capture's own record
# plus, for a revisit, the payload-bearing original's. This is the TRUE memory bound (a record can be
# large even when its entity is small — e.g. megabytes of HTTP headers — and ``Payload.length`` can
# be absent), so the read is gated on it, fail-closed: an unknown record length is treated as
# not-servable. Generous enough (4 MB) for any legitimate text page's record, small enough to cap a
# hostile one. A capture over it is reported ``too_large`` (frames-only), never read.
_MAX_RECORD_BYTES = 4_000_000


def _index_facts(
    session: Session, cap: Capture
) -> tuple[str | None, int | None, int] | None:
    """Index-only facts for ``cap`` (``(served_mime, payload_len, max_record_bytes)``) — NO body read.

    Returns ``None`` when the INDEX already shows ``cap`` is not servable, so the caller 404s it
    **indistinguishably from an absent capture** (no existence oracle, and no leak before the
    mime/size early-returns). This mirrors every structural condition under which
    :func:`replay.read_identity` returns ``None`` / cannot read, decided here from index columns alone:

    * the matched capture's own record is unreadable (no segment / offset / record length), or
    * ``cap`` is a revisit with no referent, or whose original is missing, on unpublished storage, or
      itself has no readable record (a dangling / unservable revisit).

    ``max_record_bytes`` is the largest compressed WARC record the read will pull (the matched
    capture's own, plus the payload-bearing original's for a revisit) — the caller's true read bound.
    ``served_mime`` prefers the capture's own indexed mime (falling back to the payload source's);
    ``payload_len`` is the entity-body size from the payload row (``None`` if unknown — then the
    record bound alone governs). The record's own served Content-Type stays authoritative and is
    re-checked after the (now-bounded) read.
    """
    if cap.warc_segment is None or cap.warc_offset is None or cap.warc_record_length is None:
        return None  # matched capture's own record is unreadable → not servable
    max_record_bytes = cap.warc_record_length

    src = cap
    if cap.record_type == "revisit":
        if not cap.refers_to_capture_id:
            return None  # dangling revisit — no referent
        orig = session.get(Capture, cap.refers_to_capture_id)
        if (
            orig is None
            or orig.warc_segment is None
            or orig.warc_segment.status != "published"
            or orig.warc_offset is None
            or orig.warc_record_length is None
        ):
            return None  # original missing / unpublished / unreadable → hide as absent
        src = orig
        max_record_bytes = max(max_record_bytes, orig.warc_record_length)

    mime = cap.mime or src.mime
    plen: int | None = None
    if src.payload_sha256:
        payload = session.get(Payload, src.payload_sha256)
        plen = payload.length if payload is not None else None
    return mime, plen, max_record_bytes


@dataclass
class TextDiff:
    """A word-level diff as render-ready segments (mirrors archive.org's added/removed highlights).

    Each segment is ``{"op": "equal"|"insert"|"delete", "text": ...}``: ``delete`` = words present in
    ``a`` but gone in ``b`` (rendered yellow), ``insert`` = words new in ``b`` (rendered blue).
    """

    segments: list[dict[str, str]] = field(default_factory=list)
    changed: bool = False
    truncated: bool = False


def compute_text_diff(text_a: str, text_b: str, *, max_tokens: int = _MAX_DIFF_TOKENS) -> TextDiff:
    """Word-level diff of two already-extracted texts, bounded to ``max_tokens`` words per side.

    PURE (no I/O). Whitespace-tokenizes each side, clips to ``max_tokens`` (flagging ``truncated``),
    then walks ``difflib.SequenceMatcher`` opcodes into equal/insert/delete segments. A ``replace``
    opcode becomes a delete (the old words) followed by an insert (the new words), matching
    archive.org's "yellow = removed, blue = added" semantics. ``changed`` is False only when the two
    texts are identical within the compared window.
    """
    a = text_a.split()
    b = text_b.split()
    truncated = len(a) > max_tokens or len(b) > max_tokens
    if truncated:
        a = a[:max_tokens]
        b = b[:max_tokens]

    # autojunk left ON: difflib's own guard against quadratic blow-up on highly repetitive input.
    matcher = difflib.SequenceMatcher(a=a, b=b)
    segments: list[dict[str, str]] = []
    changed = False
    for op, i1, i2, j1, j2 in matcher.get_opcodes():
        if op == "equal":
            segments.append({"op": "equal", "text": " ".join(a[i1:i2])})
        elif op == "delete":
            changed = True
            segments.append({"op": "delete", "text": " ".join(a[i1:i2])})
        elif op == "insert":
            changed = True
            segments.append({"op": "insert", "text": " ".join(b[j1:j2])})
        elif op == "replace":
            changed = True
            segments.append({"op": "delete", "text": " ".join(a[i1:i2])})
            segments.append({"op": "insert", "text": " ".join(b[j1:j2])})
    return TextDiff(segments=segments, changed=changed, truncated=truncated)


def build_diff(
    session: Session, store: WarcStore, url: str, ts_a: str, ts_b: str
) -> tuple[int, dict]:
    """Resolve two captures of ``url`` (nearest ``ts_a`` / ``ts_b``) and build the diff response body.

    Returns ``(http_status, json_body)``. 404 (``{"error": "not in archive"}``) for any capture that
    is absent, authz-filtered, or a dangling revisit — indistinguishable by design (no existence
    leak). When either capture is non-text the body carries ``text_diff_available: false`` (the
    frontend then shows the frames only). May raise :class:`replay.CorruptStore` /
    :class:`warcstore.WarcStoreError` (the caller maps those to 500), exactly like identity replay.
    """
    cap_a = resolve_capture(session, url, ts_a, anonymous=True)
    cap_b = resolve_capture(session, url, ts_b, anonymous=True)
    if cap_a is None or cap_b is None:
        return 404, {"error": "not in archive"}

    # Resolve index-only facts BEFORE reading any body. ``None`` means the INDEX already shows a
    # capture isn't servable (dangling/unpublished-origin revisit, unreadable record) → an honest
    # 404 indistinguishable from absent, decided BEFORE the mime/size early-returns so neither leaks.
    facts_a = _index_facts(session, cap_a)
    facts_b = _index_facts(session, cap_b)
    if facts_a is None or facts_b is None:
        return 404, {"error": "not in archive"}
    mime_a, len_a, rec_a = facts_a
    mime_b, len_b, rec_b = facts_b

    body: dict = {
        "url": cap_a.original_url,
        "a": {"timestamp": cap_a.timestamp, "mimetype": mime_a},
        "b": {"timestamp": cap_b.timestamp, "mimetype": mime_b},
    }

    if not (is_text_mime(mime_a) and is_text_mime(mime_b)):
        # One or both captures aren't text (image, font, …) — no body read, no meaningful text diff.
        # Both are servable (facts non-None), so returning their timestamps leaks nothing non-public.
        body["text_diff_available"] = False
        return 200, body

    # The public, unauthenticated read must never materialize a body just to reject/cap it. Bound it
    # on the INDEX: the compressed RECORD size (the true bytes pulled off disk, fail-closed on unknown
    # length) AND, when known, the entity size. Either over budget → honest "too large", frames only.
    too_large = (
        rec_a > _MAX_RECORD_BYTES
        or rec_b > _MAX_RECORD_BYTES
        or (len_a is not None and len_a > _MAX_PAYLOAD_BYTES)
        or (len_b is not None and len_b > _MAX_PAYLOAD_BYTES)
    )
    if too_large:
        body["text_diff_available"] = True
        body["too_large"] = True
        body["changed"] = False
        body["truncated"] = True
        body["segments"] = []
        return 200, body

    ident_a = read_identity(session, store, cap_a)
    ident_b = read_identity(session, store, cap_b)
    if ident_a is None or ident_b is None:
        # Dangling revisit (body unresolvable) — honest 404, same as replay.
        return 404, {"error": "not in archive"}

    # The record's OWN served Content-Type is authoritative; the index mime was only a pre-filter.
    # A capture whose indexed mime disagreed (rare) degrades to frames-only rather than diffing bytes
    # we shouldn't treat as text.
    if not (is_text_mime(ident_a.content_type) and is_text_mime(ident_b.content_type)):
        body["a"]["mimetype"] = ident_a.content_type
        body["b"]["mimetype"] = ident_b.content_type
        body["text_diff_available"] = False
        return 200, body

    # Decode any Content-Encoding (gzip/deflate) before extracting text, so a compressed-stored page
    # is diffed on its real markup, not the compressed bytes (which would show as a spurious change).
    diff = compute_text_diff(
        extract_text(ident_a.body, ident_a.content_encoding),
        extract_text(ident_b.body, ident_b.content_encoding),
    )
    body["a"]["mimetype"] = ident_a.content_type
    body["b"]["mimetype"] = ident_b.content_type
    body["text_diff_available"] = True
    body["too_large"] = False
    body["changed"] = diff.changed
    body["truncated"] = diff.truncated
    body["segments"] = diff.segments
    return 200, body
