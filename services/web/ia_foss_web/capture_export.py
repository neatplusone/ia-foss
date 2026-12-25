"""One archived page with what it shows (pictures, styles, scripts, fonts, frames), as a WACZ file.

The page's own capture is the one the visitor is looking at (the timestamp the app links to is
that capture's own). What it shows is found by reading it: the HTML for the files it names, each
stylesheet for its ``url()`` and ``@import``, a frame as a page of its own, a redirect to where it
led. Each address is looked up nearest to the page's moment, by the same rules replay uses
(:func:`~ia_foss_web.replay.resolve_capture`), so the package holds what replay would show. A
repeat of earlier bytes goes in with the record holding them, or not at all.

The records are copied as they are stored (read by their own offset and length, never a whole WARC
file), and indexed again in the package. Nothing that runs on the page is followed: what a script
loads while the page is open, or after a click, is not in the package; addresses that were never
captured are listed in the package description as missing, with the limit reached, if any.

Only what anyone may open is packaged. The exclusions are read again once it is finished, and if
they changed it is built again (as for a save's package, :mod:`ia_foss_web.wacz`).
"""

from __future__ import annotations

import gzip
import re
import shutil
import tempfile
import time
import zlib
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from sqlalchemy.orm import Session

from .cdx import _exclusion_conditions
from .config import settings
from .ids import new_ulid
from .models import Capture
from .replay import CorruptStore, original_servable_for, read_identity, resolve_capture
from .savepage import css_links, read_page
from .wacz import TEMP_PREFIX, WaczError, _one_at_a_time, _rules_now, pack
from .warcstore import WarcStoreError

MAX_LOOKUPS = 500
MAX_RECORDS = 250
MAX_READ_BYTES = 50 * 1024 * 1024  # stored bytes copied into the package
MAX_PARSE_BYTES = 15 * 1024 * 1024  # one page or stylesheet, decoded, read for what it names
MAX_SECONDS = 30.0
MAX_FRAME_DEPTH = 2  # a page in a frame in a frame
MAX_CSS_DEPTH = 4  # stylesheets importing stylesheets
MAX_HOPS = 5  # redirects followed from one address

_CHARSET = re.compile(r"charset\s*=\s*[\"']?([\w.:-]+)", re.I)


@dataclass
class Bundle:
    root: Capture
    records: dict[str, Capture] = field(default_factory=dict)  # capture_id -> capture, in order
    read_bytes: int = 0
    missing: list[str] = field(default_factory=list)
    limit: str = ""  # which limit stopped the search, if one did
    found: dict[str, str] = field(default_factory=dict)  # address -> the capture taken for it
    led_to: dict[str, str] = field(default_factory=dict)  # address of a redirect -> where it led


def _decoded(body: bytes, encoding: str | None, limit: int = MAX_PARSE_BYTES) -> bytes | None:
    """The body as the page's own bytes, at most ``limit`` (None: unreadable)."""
    enc = (encoding or "").strip().lower()
    if not enc and body[:2] == b"\x1f\x8b":
        enc = "gzip"  # sent compressed, stored without saying so (backfill_repair)
    try:
        if enc in ("gzip", "x-gzip"):
            return zlib.decompressobj(47).decompress(body, limit)
        if enc == "deflate":
            try:
                return zlib.decompressobj(15).decompress(body, limit)
            except zlib.error:
                return zlib.decompressobj(-15).decompress(body, limit)
        if enc == "br":
            try:
                import brotli  # type: ignore[import-not-found]
            except ImportError:
                return None
            return brotli.decompress(body)[:limit]
    except Exception:  # noqa: BLE001 — a damaged body names nothing
        return None
    if enc in ("", "identity"):
        return body[:limit]
    return None


def _text(raw: bytes, content_type: str | None) -> str:
    m = _CHARSET.search(content_type or "")
    try:
        return raw.decode(m.group(1) if m else "utf-8", errors="replace")
    except LookupError:
        return raw.decode("utf-8", errors="replace")


def collect(session: Session, store, target: str, ts: str, *, clock=time.monotonic) -> Bundle:
    """Find the capture of ``target`` at ``ts`` and every capture it shows, within the limits.
    Raises :class:`WaczError` (404) when the page itself cannot be opened."""
    started = clock()
    conds = _exclusion_conditions(session)
    root = resolve_capture(session, target, ts, conditions=conds)
    if root is None:
        raise WaczError("This page is not in the archive.", 404)
    out = Bundle(root=root)
    anchor = root.timestamp

    def take(cap: Capture) -> bool:
        """Put ``cap`` (and the record holding its bytes) in the package; False if it cannot go."""
        if cap.capture_id in out.records:
            return True
        needed = [cap]
        if cap.record_type == "revisit":
            original = session.get(Capture, cap.refers_to_capture_id) if cap.refers_to_capture_id else None
            if (
                original is None
                or original.warc_segment is None
                or original.warc_segment.status != "published"
                or not original_servable_for(session, cap, original)
            ):
                return False
            if original.capture_id not in out.records:
                needed.append(original)
        for c in needed:
            if c.warc_offset is None or c.warc_record_length is None:
                return False
        size = sum(int(c.warc_record_length) for c in needed)
        if len(out.records) + len(needed) > MAX_RECORDS or out.read_bytes + size > MAX_READ_BYTES:
            out.limit = out.limit or (
                "too many files" if len(out.records) + len(needed) > MAX_RECORDS else "too large"
            )
            return False
        for c in reversed(needed):  # the record holding the bytes first
            out.records[c.capture_id] = c
        out.read_bytes += size
        return True

    # (address, kind, depth, redirects followed); kind: "page", "css" or "file"
    todo: deque[tuple[str, str, int, int]] = deque([(root.original_url, "page", 0, 0)])
    looked: set[str] = set()
    lookups = 0
    while todo:
        url, kind, depth, hops = todo.popleft()
        if url in looked:
            continue
        if clock() - started > MAX_SECONDS:
            out.limit = out.limit or "took too long"
            break
        if lookups >= MAX_LOOKUPS:
            out.limit = out.limit or "too many addresses"
            break
        looked.add(url)
        if url == root.original_url and kind == "page" and depth == 0:
            cap = root
        else:
            lookups += 1
            cap = resolve_capture(session, url, anchor, conditions=conds)
        if cap is None:
            out.missing.append(url)
            continue
        if not take(cap):
            if not out.limit:
                out.missing.append(url)
            continue
        out.found[url] = cap.capture_id

        mime = (cap.mime or "").lower()
        status = cap.status
        is_redirect = status is not None and 300 <= status < 400
        wants_html = kind == "page" or "html" in mime
        wants_css = kind == "css" or "css" in mime
        readable = (wants_html and depth <= MAX_FRAME_DEPTH) or (wants_css and depth <= MAX_CSS_DEPTH)
        if not (is_redirect or readable):
            continue
        try:
            ident = read_identity(session, store, cap)
        except (CorruptStore, WarcStoreError):
            continue
        if ident is None:
            continue
        if ident.status is not None and 300 <= ident.status < 400:
            if ident.location and hops < MAX_HOPS:
                led_to = urljoin(cap.original_url, ident.location.strip())
                if led_to.startswith(("http://", "https://")):
                    out.led_to[url] = led_to
                    todo.appendleft((led_to, kind, depth, hops + 1))
            continue
        ctype = (ident.content_type or "").lower()
        if "html" in ctype and depth <= MAX_FRAME_DEPTH:
            raw = _decoded(ident.body, ident.content_encoding)
            if raw is None:
                continue
            for ref in read_page(_text(raw, ident.content_type), cap.original_url).resources:
                todo.append((ref, "file", depth + 1, 0))
        elif "css" in ctype and depth <= MAX_CSS_DEPTH:
            raw = _decoded(ident.body, ident.content_encoding)
            if raw is None:
                continue
            for ref in css_links(_text(raw, ident.content_type), cap.original_url):
                todo.append((ref, "file", depth + 1, 0))
    if root.capture_id not in out.records:
        raise WaczError("This page is not in the archive.", 404)
    return out


def _copy(store, bundle: Bundle, dest: Path) -> None:
    """The bundle's records into one WARC file, each as its own gzip member (a record stored
    uncompressed is compressed on the way)."""
    with open(dest, "wb") as fh:
        for cap in bundle.records.values():
            try:
                raw = store.read_record(cap.warc_segment.storage_key, cap.warc_offset, cap.warc_record_length)
            except WarcStoreError:
                raise WaczError("A saved file could not be read.", 500) from None
            if len(raw) != cap.warc_record_length:
                raise WaczError("A saved file could not be read.", 500)
            fh.write(raw if raw[:2] == b"\x1f\x8b" else gzip.compress(raw))


def file_name(bundle: Bundle) -> str:
    host = urlsplit(bundle.root.original_url).hostname or "page"
    host = re.sub(r"[^A-Za-z0-9.-]", "_", host)[:100]
    return f"{host}-{bundle.root.timestamp}.wacz"


def build(session: Session, store, target: str, ts: str) -> tuple[Path, Bundle]:
    """Build the package for the page; returns the temporary file (THE CALLER REMOVES IT) and
    what is in it. Raises :class:`WaczError`."""
    if not _one_at_a_time.acquire(blocking=False):
        raise WaczError("Another download is being prepared. Try again in a moment.", 429)
    try:
        for _attempt in (1, 2):
            before = _rules_now(session)
            path, bundle = _build_once(session, store, target, ts)
            session.rollback()
            if _rules_now(session) == before:
                return path, bundle
            path.unlink(missing_ok=True)  # an exclusion changed meanwhile: do it again
        raise WaczError("The download could not be prepared right now. Try again in a moment.", 503)
    finally:
        _one_at_a_time.release()
        session.rollback()


def _work_dir() -> Path:
    """Where a package is prepared: next to the stored captures, else the system's temp folder."""
    return Path(settings.warc_store_dir) if settings.warc_store_dir else Path(tempfile.gettempdir())


def _build_once(session: Session, store, target: str, ts: str) -> tuple[Path, Bundle]:
    root_dir = _work_dir()
    if shutil.disk_usage(root_dir).free < settings.backfill_min_free_bytes + 2 * MAX_READ_BYTES:
        raise WaczError("There is not enough room to prepare the download right now.", 507)
    bundle = collect(session, store, target, ts)
    work = Path(tempfile.mkdtemp(prefix=f"{TEMP_PREFIX}page-", dir=root_dir))
    final = root_dir / f"{TEMP_PREFIX}page-{new_ulid()}.zip"
    try:
        archive = work / "archive"
        archive.mkdir()
        warc = archive / "page.warc.gz"
        _copy(store, bundle, warc)
        root = bundle.root
        about = {"missing": bundle.missing[:1000]}
        if bundle.limit:
            about["stopped"] = bundle.limit
        pack(
            work, [warc], [{"url": root.original_url, "ts": root.timestamp}],
            f"Archived page: {root.original_url}", final, about=about,
        )
        return final, bundle
    except BaseException:
        final.unlink(missing_ok=True)
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)
