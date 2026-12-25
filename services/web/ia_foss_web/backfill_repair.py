"""Captures an earlier import from web.archive.org stored wrongly: found, fetched again, replaced.

Before these were fixed, an import

* dropped the ``Content-Encoding`` web.archive.org sends with a capture's bytes: a page that was
  sent compressed is stored compressed but not said to be, and replays as gzip gibberish;
* stored a repeat of earlier bytes with only a status and a type, so a repeat of such a page lost
  its encoding the same way;
* stored every redirect after the first at an address as a repeat of the first (all redirects
  share the empty body's digest), without its ``Location``: it replays as a blank page;
* dropped the ``Location`` of a redirect web.archive.org hands out as a redirect (in its own
  answer headers, not an x-archive-orig-* one): the same blank page.

An import of a site first looks over what earlier imports of that site brought (:func:`check`;
each capture once, ``"checked"`` in its provenance) and marks what is wrong (``"refetch"`` and the
reason). A marked capture does not count as held, so the import fetches it again. Once the new
captures are indexed, :func:`replace_refetched` removes each marked capture that now has its
replacement (same address, same moment) and points whatever referred to it at the replacement.
Until then the marked capture stays: an import cancelled halfway loses nothing.

Not found this way: a page sent with an encoding that leaves no mark in its first bytes (brotli).
"""

from __future__ import annotations

import logging
import zlib
from collections.abc import Callable

from sqlalchemy import or_
from sqlalchemy.orm import Session, aliased

from .backfill import Target
from .cdx import _match_filter
from .models import Capture, StorageObject
from .warcstore import WarcStore, WarcStoreError

log = logging.getLogger(__name__)

CHECKED = "checked"
REFETCH = "refetch"
# Enough of a record to hold its WARC and HTTP headers and the first bytes of its body.
HEAD_BYTES = 16 * 1024
# Types whose bytes are a compressed FILE (a .gz download), not a compressed sending of a page.
_FILE_TYPES = ("gzip", "tar", "zip", "compress", "octet-stream")
_BATCH = 200
# Only what is read as text is looked at: a picture or a download sent compressed still works.
_TEXT_TYPES = ("text/%", "%javascript%", "%json%", "%xml%", "%ecmascript%")


def _scope(target: Target):
    if target.match_type == "domain":
        return _match_filter("domain", target.host)
    return _match_filter(target.match_type, target.url)


def _not_marked():
    return or_(Capture.provenance.is_(None), ~Capture.provenance.has_key(REFETCH))


def _flag(capture: Capture, **values) -> None:
    capture.provenance = {**(capture.provenance or {}), **values}


def compressed_but_not_said(raw: bytes) -> bool:
    """Whether a stored response record (its first bytes, as stored) holds a body that was sent
    compressed while its headers do not say so."""
    try:
        head = zlib.decompressobj(31).decompress(raw, HEAD_BYTES)
    except zlib.error:
        return False
    _warc, sep, rest = head.partition(b"\r\n\r\n")
    if not sep:
        return False
    http, sep, body = rest.partition(b"\r\n\r\n")
    if not sep or not http.startswith(b"HTTP/"):
        return False
    headers: dict[str, str] = {}
    for line in http.decode("latin-1").split("\r\n")[1:]:
        name, colon, value = line.partition(":")
        if colon:
            headers[name.strip().lower()] = value.strip().lower()
    if "content-encoding" in headers:
        return False
    if any(t in headers.get("content-type", "") for t in _FILE_TYPES):
        return False
    return body[:2] == b"\x1f\x8b"


def check(
    session: Session,
    store: WarcStore | None,
    target: Target,
    *,
    progress: Callable[[int, int], None] = lambda _done, _total: None,
    should_stop: Callable[[], bool] = lambda: False,
) -> int:
    """Mark what earlier imports of ``target`` stored wrongly; returns how many are marked now."""
    scope = _scope(target)
    marked = 0

    # Redirects stored as a repeat of an earlier redirect: their Location is gone.
    original = aliased(Capture)
    redirects = (
        session.query(Capture)
        .join(original, Capture.refers_to_capture_id == original.capture_id)
        .filter(
            scope, Capture.source == "backfill", Capture.record_type == "revisit",
            original.status.between(300, 399), _not_marked(),
        )
        .all()
    )
    for c in redirects:
        _flag(c, **{REFETCH: "a redirect stored without where it led"})
        marked += 1
    # Redirects stored without their Location (it came in the Wayback's own answer headers).
    for c in session.query(Capture).filter(
        scope, Capture.source == "backfill", Capture.record_type == "response",
        Capture.status.between(300, 399), Capture.redirect_target.is_(None), _not_marked(),
    ):
        _flag(c, **{REFETCH: "a redirect stored without where it led"})
        marked += 1
    session.commit()

    if store is None:
        return marked
    # Pages sent compressed, stored without saying so; and the repeats of them.
    todo = [
        cid for (cid,) in session.query(Capture.capture_id).filter(
            scope, Capture.source == "backfill", Capture.record_type == "response",
            Capture.warc_offset.is_not(None), Capture.warc_record_length.is_not(None),
            or_(*(Capture.mime.ilike(t) for t in _TEXT_TYPES)),
            or_(Capture.provenance.is_(None), ~Capture.provenance.has_key(CHECKED)),
        ).order_by(Capture.capture_id)
    ]
    for at in range(0, len(todo), _BATCH):
        if should_stop():
            break
        progress(at, len(todo))
        rows = (
            session.query(Capture, StorageObject.storage_key)
            .join(StorageObject, Capture.warc_segment_id == StorageObject.id)
            .filter(Capture.capture_id.in_(todo[at:at + _BATCH]))
            .all()
        )
        broken: list[str] = []
        for c, key in rows:
            try:
                raw = store.read_record(key, c.warc_offset, min(c.warc_record_length, HEAD_BYTES))
            except WarcStoreError:
                log.warning("could not read %s@%s to check it", key, c.warc_offset)
                continue  # left unchecked: looked at again next time
            if compressed_but_not_said(raw):
                _flag(c, **{CHECKED: 1, REFETCH: "sent compressed, stored without saying so"})
                broken.append(c.capture_id)
                marked += 1
            else:
                _flag(c, **{CHECKED: 1})
        if broken:
            for r in session.query(Capture).filter(
                Capture.refers_to_capture_id.in_(broken), Capture.source == "backfill",
                _not_marked(),
            ):
                _flag(r, **{REFETCH: "a repeat of a page sent compressed, stored without saying so"})
                marked += 1
        session.commit()
    progress(len(todo), len(todo))
    return marked


def replace_refetched(session: Session, target: Target | None = None) -> int:
    """Remove every marked capture whose replacement has been indexed; returns how many."""
    query = session.query(Capture).filter(
        Capture.provenance.is_not(None), Capture.provenance.has_key(REFETCH)
    )
    if target is not None:
        query = query.filter(_scope(target))
    replaced = 0
    for old in query.order_by(Capture.record_type.desc()).all():  # repeats before what they repeat
        new = (
            session.query(Capture)
            .filter(
                Capture.urlkey == old.urlkey, Capture.timestamp == old.timestamp,
                Capture.original_url == old.original_url, Capture.capture_id != old.capture_id,
                Capture.published.is_(True), _not_marked(),
            )
            .order_by(Capture.created_at.desc())
            .first()
        )
        if new is None:
            continue
        # What referred to the old capture repeats the same bytes: point it at a record that
        # holds them (the replacement, or what the replacement itself repeats).
        holder = new.capture_id if new.record_type != "revisit" else new.refers_to_capture_id
        referrers = session.query(Capture).filter(Capture.refers_to_capture_id == old.capture_id)
        if referrers.count():
            if holder is None or holder == old.capture_id:
                continue
            referrers.update({Capture.refers_to_capture_id: holder}, synchronize_session=False)
        session.delete(old)
        session.flush()
        replaced += 1
    session.commit()
    return replaced
