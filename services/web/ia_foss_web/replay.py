"""Raw identity (``id_``/``ir_``) record replay (CONTRACT §5, docs/contract/replay-security.md).

Serves the exact archived bytes of a capture — no rewriting — read from the stored WARC via a
:class:`~ia_foss_web.warcstore.WarcStore`. This is the raw-bytes primitive beneath replay; pywb's
rewritten/framed replay (every other modifier) is a SEPARATE WSGI process (D15) and is NOT here.

Delivery follows the DOWNLOAD-origin contract (replay-security §4c): forced ``attachment`` +
``nosniff`` + an inert CSP, so hostile archived HTML/JS can never execute in a document context.
The public-mode origin topology (three distinct sites, HTTPS) is not implemented here — the app
refuses to boot in public mode (see :func:`ia_foss_web.config.validate_public_origins`); this module
is reached only in self-host (single-origin) mode.

Correctness notes (independently reviewed):
* **Revisit metadata (R3).** A ``warc/revisit`` row reuses only the *payload*; its own HTTP status/
  Content-Type/Location may differ. We read status/CT/Location from the matched capture's OWN record
  and resolve the *body* (and its Content-Encoding) through ``refers_to_capture_id`` to the original.
* **Content-Encoding (R2).** The archived ``Content-Encoding`` is preserved on the response; transfer
  framing is dropped and Content-Length is set from the emitted body (by the HTTP layer).
* **Target + query (R4).** The replay target is rebuilt from the RAW request path + raw query string
  (escaping preserved) before SURT canonicalization — the query string is part of the archived URL.
"""

from __future__ import annotations

import datetime as _dt
import io
import logging
import re
from dataclasses import dataclass
from urllib.parse import quote, urljoin

from sqlalchemy.orm import Session
from surt import surt
from warcio.archiveiterator import ArchiveIterator

from .cdx import _exclusion_conditions
from .ids import sha1_b32
from .ingest import _read_entity_body
from .models import Capture, Payload, StorageObject

logger = logging.getLogger(__name__)

# Identity (raw) modifiers — the only ones this engine serves (replay-security §2).
IDENTITY_MODS = ("id_", "ir_")

# Static DOWNLOAD-origin security headers (replay-security §4c). Content-Disposition/Encoding/
# Location are added per-response.
IDENTITY_SECURITY_HEADERS: dict[str, str] = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    # never kept by a browser or a cache: a copy would outlive an exclusion or a change of access
    "Cache-Control": "private, no-store",
}

_HEAD_RE = re.compile(r"^(\d{1,14})([a-z]+_)?$")


class CorruptStore(Exception):
    """Stored bytes could not be read or failed the digest check (→ HTTP 500)."""


@dataclass
class IdentityResponse:
    status: int | None
    content_type: str | None
    location: str | None
    content_encoding: str | None
    body: bytes
    target_url: str


# --- URL path parsing ----------------------------------------------------------

def parse_head(head: str) -> tuple[str, str] | None:
    """Split the first ``/web`` path segment into ``(timestamp, modifier)``.

    ``20260102030405`` → ``("20260102030405", "")``; ``…id_`` → ``(ts, "id_")``; ``*`` → the
    capture-list form ``("*", "")``. Returns ``None`` for a non-timestamp segment.
    """
    if head == "*":
        return ("*", "")
    m = _HEAD_RE.match(head)
    if not m:
        return None
    return (m.group(1), m.group(2) or "")


def reconstruct_target(raw_path: str, raw_query: str) -> str:
    """Rebuild the archived target URL from the RAW request path + raw query (R4).

    ``raw_path`` is ``/web/{head}/{target...}`` undecoded; the target is everything after the
    third slash (its own ``//`` and escapes preserved). The query string is re-appended, and a
    missing scheme defaults to ``https://`` (SURT keys are scheme-agnostic, so this matches a
    capture stored under either scheme).
    """
    parts = raw_path.split("/", 3)
    target = parts[3] if len(parts) >= 4 else ""
    if not target:
        return ""
    if raw_query:
        target = f"{target}?{raw_query}"
    head = target.split("?", 1)[0]
    if "://" not in head:
        target = "https://" + target
    return target


# --- timestamps (true epoch distance; mirror of the TS nearestCapture) ---------

def _pad_ts14(partial: str) -> str:
    d = re.sub(r"\D", "", partial)[:14]
    year = (d[:4] + "0000")[:4]
    mon = d[4:6] if len(d) >= 6 else "01"
    day = d[6:8] if len(d) >= 8 else "01"
    hh = d[8:10] if len(d) >= 10 else "00"
    mi = d[10:12] if len(d) >= 12 else "00"
    ss = d[12:14] if len(d) >= 14 else "00"
    return f"{year}{mon}{day}{hh}{mi}{ss}"


def _ts14_as_datetime(ts: str) -> _dt.datetime:
    t = _pad_ts14(ts)
    return _dt.datetime(
        int(t[0:4]), int(t[4:6]), int(t[6:8]), int(t[8:10]), int(t[10:12]), int(t[12:14]),
        tzinfo=_dt.UTC,
    )


def _ts14_to_epoch(ts: str) -> int:
    return int(_ts14_as_datetime(ts).timestamp())


def valid_timestamp(ts: str) -> bool:
    """True if the (padded) request timestamp is a real calendar instant (CONTRACT §1).

    Rejects impossible dates like ``20260230000000`` (Feb 30) and year 0 before any DB query,
    so an invalid timestamp becomes a clean 400 rather than an unhandled 500 in nearest-match.
    """
    try:
        _ts14_as_datetime(ts)
    except ValueError:
        return False
    return True


# --- resolution ----------------------------------------------------------------

def resolve_capture(
    session: Session, target_url: str, ts: str, *, anonymous: bool = True, conditions: list | None = None
) -> Capture | None:
    """Nearest authorized capture of ``target_url`` to ``ts`` (None if none visible).

    Reuses the CDX authz/exclusion rules (D16′): ``published`` + ``visibility='public'`` for
    anonymous callers + exclusion predicates. The capture's own WARC segment must be a
    ``published`` storage object (CONTRACT §8.4) — an ``open``/``sealed`` segment is not servable,
    so it is filtered out here (a revisit's payload-bearing original is re-checked in
    :func:`read_identity`). Exact timestamp wins; otherwise nearest by true epoch distance,
    ties→earlier (timestamp then capture_id).

    Resolution is index-driven (``ix_capture_urlkey_timestamp``): rather than materializing a
    URL's full capture history, it takes the exact row, else the nearest predecessor and successor
    (one ordered row each) and compares their true epoch distance — bounded regardless of how many
    times the URL was captured.

    ``conditions``: the exclusion predicates, when the caller resolves many addresses at once and
    has read them already (:func:`~ia_foss_web.cdx._exclusion_conditions`).
    """
    urlkey = surt(target_url)
    base = session.query(Capture).join(
        StorageObject, Capture.warc_segment_id == StorageObject.id
    ).filter(
        Capture.published.is_(True),
        Capture.urlkey == urlkey,
        StorageObject.status == "published",
    )
    if anonymous:
        base = base.filter(Capture.visibility == "public")
    for cond in _exclusion_conditions(session) if conditions is None else conditions:
        base = base.filter(cond)

    exact = base.filter(Capture.timestamp == ts).order_by(Capture.capture_id.asc()).first()
    if exact is not None:
        return exact

    padded = _pad_ts14(ts)
    predecessor = (
        base.filter(Capture.timestamp <= padded)
        .order_by(Capture.timestamp.desc(), Capture.capture_id.asc())
        .first()
    )
    successor = (
        base.filter(Capture.timestamp >= padded)
        .order_by(Capture.timestamp.asc(), Capture.capture_id.asc())
        .first()
    )
    candidates = [c for c in (predecessor, successor) if c is not None]
    if not candidates:
        return None
    target_epoch = _ts14_to_epoch(ts)
    return min(
        candidates,
        key=lambda c: (abs(_ts14_to_epoch(c.timestamp) - target_epoch), c.timestamp, c.capture_id),
    )


# --- raw record reads ----------------------------------------------------------

def _extract_meta(http_headers) -> tuple[int | None, str | None, str | None, str | None]:
    """(status, content_type, location, content_encoding) from a record's HTTP headers.

    The **full** Content-Type is preserved — charset and multipart ``boundary`` are part of
    how the bytes must be interpreted (R2-03), so they are never truncated at the ``;``.
    """
    if http_headers is None:
        return (None, None, None, None)
    code = http_headers.get_statuscode()
    status = int(code) if code and code.strip().isdigit() else None
    ct = http_headers.get_header("Content-Type")
    ct = ct.strip() if ct else None
    loc = http_headers.get_header("Location")
    ce = http_headers.get_header("Content-Encoding")
    return (status, ct or None, loc or None, ce or None)


def _read_meta(store, capture: Capture) -> tuple[int | None, str | None, str | None, str | None] | None:
    """(status, content_type, location, content_encoding) from a capture's own WARC record."""
    seg = capture.warc_segment
    if seg is None or capture.warc_offset is None or capture.warc_record_length is None:
        return None
    raw = store.read_record(seg.storage_key, capture.warc_offset, capture.warc_record_length)
    for rec in ArchiveIterator(io.BytesIO(raw)):
        if rec.http_headers is not None:
            return _extract_meta(rec.http_headers)
        if rec.rec_type == "resource":
            # Resource record (R1): no HTTP envelope — ingest took the MIME from the WARC record
            # header (`_mime_from_http` for response/resource only), so replay must too, or the
            # archived Content-Type is lost. Resource records carry no HTTP status/Location/
            # Content-Encoding; status None → the app serves an implicit 200.
            ct = rec.rec_headers.get_header("Content-Type") if rec.rec_headers else None
            ct = ct.strip() if ct else None
            return (None, ct or None, None, None)
        # Any OTHER headerless record (e.g. a revisit with no HTTP metadata of its own) reports
        # all-absent, so read_identity borrows the original's status/CT/Location. A revisit's WARC
        # container Content-Type (``application/http; msgtype=response``) is framing, not the
        # resource's type, and must never leak through here (R2DELTA-01).
        return (None, None, None, None)
    return None


def _read_body(store, capture: Capture) -> tuple[bytes, str | None] | None:
    """(entity_body, content_encoding) from a capture's own WARC record."""
    seg = capture.warc_segment
    if seg is None or capture.warc_offset is None or capture.warc_record_length is None:
        return None
    raw = store.read_record(seg.storage_key, capture.warc_offset, capture.warc_record_length)
    for rec in ArchiveIterator(io.BytesIO(raw)):
        body = _read_entity_body(rec)
        ce = rec.http_headers.get_header("Content-Encoding") if rec.http_headers else None
        return (body, ce or None)
    return None


_VISIBILITY_RANK = {"public": 0, "unlisted": 1, "private": 2}


def original_servable_for(session: Session, revisit: Capture, original: Capture) -> bool:
    """May ``original``'s body be served as the body of ``revisit``?

    Only when the original is itself in the archive (published, not a revisit), at least as
    visible as the revisit, and not hidden by an exclusion — checked now, at replay, so a later
    takedown or exclusion of the original also stops every revisit that borrows from it.
    """
    if not original.published or original.record_type == "revisit":
        return False
    mine = _VISIBILITY_RANK.get(revisit.visibility, 2)
    theirs = _VISIBILITY_RANK.get(original.visibility, 2)
    if theirs > mine:
        return False
    q = session.query(Capture.capture_id).filter(Capture.capture_id == original.capture_id)
    for cond in _exclusion_conditions(session):
        q = q.filter(cond)
    return q.first() is not None


def read_identity(session: Session, store, capture: Capture) -> IdentityResponse | None:
    """Assemble the identity response for ``capture`` (None if the body is unresolvable).

    Metadata (status/CT/Location) comes from the matched capture's OWN record; the body (and its
    Content-Encoding) from the payload-bearing capture (the original, for a revisit). Verifies the
    body digest against the recorded payload SHA-1. Returns None for a dangling revisit (→ 404);
    raises CorruptStore on a short read or digest mismatch (→ 500).
    """
    meta = _read_meta(store, capture)
    if meta is None:
        raise CorruptStore(f"no readable record for capture {capture.capture_id}")
    status, content_type, location, _meta_ce = meta

    if capture.record_type == "revisit":
        if not capture.refers_to_capture_id:
            return None  # dangling revisit — body not resolvable
        original = session.get(Capture, capture.refers_to_capture_id)
        # Fail closed (R2): the payload-bearing original must itself be backed by a *published*
        # storage object (CONTRACT §8.4). An original on an open/sealed segment is not servable,
        # so a revisit that points at one resolves to an honest 404, never half-served bytes.
        if (
            original is None
            or original.warc_segment is None
            or original.warc_segment.status != "published"
        ):
            return None
        # A revisit only says "the same bytes as before". It must not open up an original that
        # could not be seen itself: one taken out of the archive, hidden by an exclusion, or less
        # visible than the revisit (a public revisit — in a WARC anyone can write — pointing at a
        # private page would otherwise hand out that page's body).
        if not original_servable_for(session, capture, original):
            return None
        body_src = original
        # Fallback: a revisit with no HTTP metadata of its own borrows the original's.
        if status is None and content_type is None and location is None:
            ometa = _read_meta(store, original)
            if ometa is not None:
                status, content_type, location, _ = ometa
    else:
        body_src = capture

    bres = _read_body(store, body_src)
    if bres is None:
        raise CorruptStore(f"no readable payload for capture {capture.capture_id}")
    body, content_encoding = bres

    if capture.payload_sha256:
        payload = session.get(Payload, capture.payload_sha256)
        if payload is not None and sha1_b32(body) != payload.sha1_b32:
            raise CorruptStore(
                f"payload digest mismatch for capture {capture.capture_id}: "
                f"stored {payload.sha1_b32}, computed {sha1_b32(body)}"
            )

    return IdentityResponse(
        status=status,
        content_type=content_type,
        location=location,
        content_encoding=content_encoding,
        body=body,
        target_url=capture.original_url,
    )


# --- response headers ----------------------------------------------------------

def _last_segment(target_url: str) -> str:
    path = target_url.split("?", 1)[0].split("#", 1)[0]
    return path.rstrip("/").rsplit("/", 1)[-1]


def sanitize_filename(target_url: str, ts: str) -> str:
    """A safe **ASCII** download filename from the URL's last path segment.

    Restricted to printable ASCII (code points 32–126) minus header-structural characters,
    because HTTP header values serialize as Latin-1 — a non-Latin filename would otherwise raise
    UnicodeEncodeError when the response is built (R2-04). The full UTF-8 name is carried
    separately via RFC 5987 ``filename*`` in :func:`build_identity_headers`.
    """
    seg = _last_segment(target_url)
    seg = "".join(ch for ch in seg if 32 <= ord(ch) < 127 and ch not in '"\\;/')
    return seg or f"{ts}.bin"


def build_identity_headers(resp: IdentityResponse, ts: str) -> dict[str, str]:
    """Full DOWNLOAD-origin header set (replay-security §4c) for an identity response.

    Sets the complete archived ``Content-Type`` explicitly (so the HTTP layer never appends a
    replacement charset — R2-03). ``Content-Length`` is intentionally NOT set here — the HTTP
    layer derives it from the emitted body (stripped transfer framing, R2). The filename is
    ASCII in ``filename=`` with the real UTF-8 name added as RFC 5987 ``filename*`` (R2-04).
    """
    headers = dict(IDENTITY_SECURITY_HEADERS)
    headers["Content-Type"] = resp.content_type or "application/octet-stream"

    ascii_name = sanitize_filename(resp.target_url, ts)
    disposition = f'attachment; filename="{ascii_name}"'
    raw_name = _last_segment(resp.target_url)
    if raw_name and raw_name != ascii_name:
        disposition += f"; filename*=UTF-8''{quote(raw_name, safe='')}"
    headers["Content-Disposition"] = disposition

    if resp.content_encoding:
        headers["Content-Encoding"] = resp.content_encoding
    if resp.location:
        # Where the archived answer pointed, for tools that want it — NOT as a real `Location`:
        # that would send the visitor's browser off to the live web (or anywhere the archived
        # page chose) from our own address.
        headers["X-Archive-Orig-Location"] = resp.location
    return headers


def archived_redirect(resp: IdentityResponse, urlkey: str, ts: str, mod: str) -> str | None:
    """Where a download of a captured redirect goes: the download of the capture it led to, on
    this same address (``/web/{ts}{mod}/{url}``), as the Wayback does. ``None`` when it is not a
    redirect, names no http(s) address, or leads back to its own address (that would come
    straight back here: the captured answer is then handed out as it is)."""
    if resp.status is None or not 300 <= resp.status < 400 or not resp.location:
        return None
    led_to = urljoin(resp.target_url, resp.location.strip())
    if not re.match(r"^https?://[^/\s]", led_to, re.I):
        return None
    try:
        if surt(led_to) == urlkey:
            return None
    except Exception:  # noqa: BLE001 — an address the canonicalizer cannot read goes nowhere
        return None
    return f"/web/{ts}{mod}/{led_to}"
