"""The page a captured redirect also sent, shown instead of the redirect ("as sent").

Some sites answer with a redirect AND a whole page: the program sends the redirect, forgets to
stop, and renders the page into the same answer (seen in the wild: a 302 to /login
carrying 36 KB of the page behind it). A browser follows the redirect and never shows that page;
the Wayback Machine does the same. This archive replays it the same way, and also offers it as
sent: the second replay collection ``sent`` (pywb-config.yaml) reads its index from
``/internal/cdx-as-sent`` and its records from ``/internal/warc/as-sent~<capture>.warc.gz``.

That index is the ordinary one (:func:`ia_foss_web.cdx.run_internal_cdx`, the same rules for who
may see what), except that a redirect which sent a page of at least :data:`MIN_SENT_PAGE` bytes is
listed as a page (status 200) held in a record of its own: the stored record written again with
status 200 and without its ``Location``, every other header and the body exactly as stored.
Redirects with nothing but a server's "moved" note in them stay redirects there too.

The record is rebuilt the same way, byte for byte, every time it is asked for (its record id is
derived from the capture, its date is the capture's), so the length the index gives pywb always
matches what is served.
"""

from __future__ import annotations

import io
import re
import threading
import uuid
from collections import OrderedDict

from sqlalchemy.orm import Session
from warcio.archiveiterator import ArchiveIterator
from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

from .cdx import _exclusion_conditions
from .ingest import _read_entity_body
from .models import Capture, Payload, StorageObject
from .warcstore import WarcStoreError

# Below this a redirect's body is a server's "moved here" note, not a page of the site.
MIN_SENT_PAGE = 1024
MAX_SENT_PAGE = 20 * 1024 * 1024
PREFIX = "as-sent~"
_NAME = re.compile(r"^as-sent~([0-9A-Z]{26})\.warc\.gz$")
_NAMESPACE = uuid.UUID("6f1d3c55-4a6e-4c55-9a4f-1e0c0a1b5e27")
_DROP = {"location", "transfer-encoding", "content-length"}

_cache: OrderedDict[str, bytes] = OrderedDict()
_cache_lock = threading.Lock()
_CACHE_SIZE = 32


def sent_a_page(status: str | int | None, size: str | int | None) -> bool:
    """Whether a capture with this status and content size is a redirect that sent a page."""
    try:
        code, n = int(status), int(size)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False
    return 300 <= code < 400 and code != 304 and MIN_SENT_PAGE <= n <= MAX_SENT_PAGE


def record_name(capture_id: str) -> str:
    return f"{PREFIX}{capture_id}.warc.gz"


def capture_of(name: str) -> str | None:
    m = _NAME.match(name)
    return m.group(1) if m else None


def _rebuild(raw: bytes, capture_id: str) -> bytes | None:
    for rec in ArchiveIterator(io.BytesIO(raw)):
        if rec.rec_type != "response" or rec.http_headers is None:
            return None
        date = rec.rec_headers.get_header("WARC-Date")
        uri = rec.rec_headers.get_header("WARC-Target-URI")
        if not date or not uri:
            return None
        kept = [(n, v) for n, v in rec.http_headers.headers if n.lower() not in _DROP]
        body = _read_entity_body(rec)
        kept.append(("Content-Length", str(len(body))))
        out = io.BytesIO()
        writer = WARCWriter(out, gzip=True)
        record = writer.create_warc_record(
            uri,
            "response",
            payload=io.BytesIO(body),
            http_headers=StatusAndHeaders("200 OK", kept, protocol="HTTP/1.1"),
            warc_headers_dict={
                "WARC-Date": date,
                "WARC-Record-ID": f"<urn:uuid:{uuid.uuid5(_NAMESPACE, capture_id)}>",
            },
        )
        writer.write_record(record)
        return out.getvalue()
    return None


def record_for(session: Session, store, capture_id: str) -> bytes | None:
    """The page-as-sent record of ``capture_id``, or None when it has none anyone may see."""
    q = (
        session.query(Capture, StorageObject.storage_key, Payload.length)
        .join(StorageObject, Capture.warc_segment_id == StorageObject.id)
        .join(Payload, Capture.payload_sha256 == Payload.sha256)
        .filter(
            Capture.capture_id == capture_id,
            Capture.published.is_(True),
            Capture.visibility == "public",
            Capture.record_type == "response",
            StorageObject.status == "published",
        )
    )
    for cond in _exclusion_conditions(session):
        q = q.filter(cond)
    found = q.first()
    if found is None:
        return None
    cap, key, size = found
    if not sent_a_page(cap.status, size) or cap.warc_offset is None or cap.warc_record_length is None:
        return None
    with _cache_lock:
        if capture_id in _cache:
            _cache.move_to_end(capture_id)
            return _cache[capture_id]
    try:
        raw = store.read_record(key, cap.warc_offset, cap.warc_record_length)
    except WarcStoreError:
        return None
    built = _rebuild(raw, capture_id)
    if built is not None:
        with _cache_lock:
            _cache[capture_id] = built
            while len(_cache) > _CACHE_SIZE:
                _cache.popitem(last=False)
    return built


def as_sent_rows(session: Session, store, rows: list[dict]) -> list[dict]:
    """The internal index rows with each redirect that sent a page listed as that page."""
    out = []
    for row in rows:
        if row.get("mimetype") != "warc/revisit" and sent_a_page(row.get("statuscode"), row.get("size")):
            built = record_for(session, store, row["capture_id"]) if store is not None else None
            if built is not None:
                row = {
                    **row, "statuscode": "200", "filename": record_name(row["capture_id"]),
                    "offset": "0", "length": str(len(built)),
                }
        out.append(row)
    return out
