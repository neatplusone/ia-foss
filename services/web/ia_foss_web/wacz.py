"""Package the captures of one save as a WACZ file (Web Archive Collection Zipped, 1.1.1).

Layout, as the specification asks::

    archive/<name>.warc.gz      the WARC files of the save (stored in the zip uncompressed, so
                                a reader can seek into them)
    indexes/index.cdx           sorted CDXJ, one line per record, pointing into archive/
    pages/pages.jsonl           the pages that were saved (the entry points)
    datapackage.json            what is in the package, each file with its SHA-256 and size
    datapackage-digest.json     the SHA-256 of datapackage.json

Only what a visitor could open in this archive right now is packaged. The records are chosen
by the same rules replay uses (published, public, not covered by an exclusion: by address, by
capture or by content), and a WARC that holds a record no longer shown is written again without
it. A page's screenshot goes in with the page, unless the page or the address the browser ended
up on has been excluded since. Because an exclusion may arrive while a package is being built,
the rules are read again when it is finished, and if they changed it is built again.

What has already been downloaded or mailed cannot be taken back: an exclusion made later hides
captures here, and keeps new packages from holding them, nothing more.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import shutil
import tempfile
import threading
import zipfile
from pathlib import Path

from cdxj_indexer.main import CDXJIndexer
from sqlalchemy.orm import Session
from surt import surt
from warcio.archiveiterator import ArchiveIterator

from . import __version__
from .cdx import _exclusion_conditions
from .config import settings
from .exclusions import Rules
from .ids import new_ulid
from .models import Capture, Exclusion, SaveJob, Screenshot, StorageObject
from .warcstore import WarcStoreError, store_from_settings

WACZ_VERSION = "1.1.1"
TEMP_PREFIX = ".wacz-"
_KEPT_TYPES = ("response", "revisit", "resource")
_one_at_a_time = threading.BoundedSemaphore(1)


class WaczError(Exception):
    """No package can be had; ``status`` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def _rules_now(session: Session) -> tuple:
    """The exclusions in force, as one comparable value."""
    rows = session.query(Exclusion.id).filter(Exclusion.lifted_at.is_(None)).order_by(Exclusion.id).all()
    return tuple(r[0] for r in rows)


def _iso(ts14: str) -> str:
    return _dt.datetime.strptime(ts14, "%Y%m%d%H%M%S").strftime("%Y-%m-%dT%H:%M:%SZ")


def _sha256(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


def _fetch(store, name: str, size: int, dest: Path) -> None:
    with open(dest, "wb") as out:
        for chunk in store.iter_range(name, 0, size):
            out.write(chunk)


def _copy_shown(src: Path, dest: Path, shown: set[int]) -> int:
    """Write to ``dest`` the records of ``src`` that start at an offset in ``shown``, byte for
    byte (each record is its own gzip member). Returns how many were written."""
    spans: list[tuple[int, int]] = []
    with open(src, "rb") as fh:
        it = ArchiveIterator(fh)
        for rec in it:
            kind = rec.rec_type
            offset = it.get_record_offset()
            length = it.get_record_length()  # drains the record
            if kind in _KEPT_TYPES and offset in shown:
                spans.append((offset, length))
    with open(src, "rb") as fh, open(dest, "wb") as out:
        for offset, length in spans:
            fh.seek(offset)
            left = length
            while left > 0:
                chunk = fh.read(min(left, 1 << 20))
                if not chunk:
                    raise WaczError("A saved file could not be read.", 500)
                out.write(chunk)
                left -= len(chunk)
    return len(spans)


def build(session: Session, job: SaveJob) -> Path:
    """Build the package for ``job`` and return the temporary file it is in. THE CALLER REMOVES
    IT. Raises :class:`WaczError` when there is nothing to package or no room to do it."""
    if job.status != "done":
        raise WaczError("This save has not finished.", 409)
    store = store_from_settings()
    if store is None or not settings.warc_store_dir:
        raise WaczError("This archive has no place to store captures.", 503)
    if not _one_at_a_time.acquire(blocking=False):
        raise WaczError("Another download is being prepared. Try again in a moment.", 429)
    try:
        for _attempt in (1, 2):
            before = _rules_now(session)
            out = _build_once(session, job, store)
            session.rollback()
            if _rules_now(session) == before:
                return out
            out.unlink(missing_ok=True)  # an exclusion changed meanwhile: do it again
        raise WaczError("The download could not be prepared right now. Try again in a moment.", 503)
    finally:
        _one_at_a_time.release()
        session.rollback()


def _build_once(session: Session, job: SaveJob, store) -> Path:  # noqa: C901
    saved = [p for p in job.pages or [] if p.get("state") == "saved" and p.get("warc")]
    names = list(dict.fromkeys(Path(p["warc"]).name for p in saved))
    objects = {
        o.storage_key: o
        for o in session.query(StorageObject)
        .filter(StorageObject.storage_key.in_(names), StorageObject.status == "published")
        .all()
    } if names else {}
    names = [n for n in names if n in objects]
    if not names:
        raise WaczError("Nothing of this save is in the archive any more.", 404)
    total = sum(int(objects[n].size or 0) for n in names)
    if total > settings.save_wacz_max_bytes:
        raise WaczError("This save is too large to download as one file.", 413)
    root = Path(settings.warc_store_dir)
    if shutil.disk_usage(root).free < settings.backfill_min_free_bytes + 2 * total:
        raise WaczError("There is not enough room to prepare the download right now.", 507)

    # What a visitor may open right now: the same rules replay applies.
    shown_q = session.query(
        Capture.warc_segment_id, Capture.warc_offset, Capture.urlkey, Capture.timestamp
    ).filter(
        Capture.warc_segment_id.in_([objects[n].id for n in names]),
        Capture.published.is_(True),
        Capture.visibility == "public",
    )
    for cond in _exclusion_conditions(session):
        shown_q = shown_q.filter(cond)
    by_id = {objects[n].id: n for n in names}
    shown: dict[str, set[int]] = {n: set() for n in names}
    open_pages: set[tuple[str, str]] = set()
    for segment, offset, urlkey, stamp in shown_q.all():
        shown[by_id[segment]].add(int(offset))
        open_pages.add((urlkey, stamp))
    rules = Rules(session)
    for pic in session.query(Screenshot).filter(Screenshot.storage_key.in_(names)).all():
        if (pic.urlkey, pic.timestamp) in open_pages and not rules.hidden(pic.final_url):
            shown[pic.storage_key].add(int(pic.warc_offset))

    work = Path(tempfile.mkdtemp(prefix=f"{TEMP_PREFIX}{job.id}-", dir=root))
    final = root / f"{TEMP_PREFIX}{job.id}-{new_ulid()}.zip"
    try:
        archive = work / "archive"
        archive.mkdir()
        kept: list[Path] = []
        for name in names:
            if not shown[name]:
                continue
            raw = work / "raw.warc.gz"
            try:
                _fetch(store, name, int(objects[name].size or 0), raw)
            except WarcStoreError:
                raise WaczError("A saved file could not be read.", 500) from None
            if _copy_shown(raw, archive / name, shown[name]):
                kept.append(archive / name)
            else:
                (archive / name).unlink(missing_ok=True)
            raw.unlink(missing_ok=True)
        if not kept:
            raise WaczError("Nothing of this save can be shown any more.", 404)

        listed = [p for p in saved if (surt(p["url"]), p.get("timestamp")) in open_pages]
        pack(
            work, kept,
            [{"url": p["url"], "ts": p["timestamp"], "title": p.get("title") or ""} for p in listed],
            f"Saved pages: {job.url}", final,
        )
        return final
    except BaseException:
        final.unlink(missing_ok=True)
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)


def pack(
    work: Path, warcs: list[Path], pages: list[dict], title: str, final: Path, *, about: dict | None = None
) -> None:
    """Write the WACZ ``final`` from the WARC files ``warcs`` (each record its own gzip member):
    index them, list ``pages`` (``url``, 14-digit ``ts``, ``title``; the first is the main page)
    and describe it all; ``about`` goes in the description as ``ia_foss`` (what is missing).
    ``work`` is a scratch folder the caller removes."""
    index = work / "index.cdx"
    CDXJIndexer(output=str(index), inputs=[str(p) for p in warcs], sort=True).process_all()

    pages_file = work / "pages.jsonl"
    with open(pages_file, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"format": "json-pages-1.0", "id": "pages", "title": "All Pages"}) + "\n")
        for p in pages:
            entry = {"id": new_ulid(), "url": p["url"], "ts": _iso(p["ts"])}
            if p.get("title"):
                entry["title"] = p["title"]
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")

    members = [(f"archive/{p.name}", p) for p in warcs]
    members += [("indexes/index.cdx", index), ("pages/pages.jsonl", pages_file)]
    resources = []
    for arc, path in members:
        digest, size = _sha256(path)
        resources.append({"name": Path(arc).name, "path": arc, "hash": f"sha256:{digest}", "bytes": size})
    package = {
        "profile": "data-package",
        "wacz_version": WACZ_VERSION,
        "title": title[:300],
        "created": _dt.datetime.now(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "software": f"IA-FOSS web engine {__version__}",
        "resources": resources,
    }
    if pages:
        package["mainPageUrl"] = pages[0]["url"]
        package["mainPageDate"] = _iso(pages[0]["ts"])
    if about:
        package["ia_foss"] = about
    package_bytes = json.dumps(package, indent=2, ensure_ascii=False).encode("utf-8")
    digest_bytes = json.dumps(
        {"path": "datapackage.json", "hash": "sha256:" + hashlib.sha256(package_bytes).hexdigest()},
        indent=2,
    ).encode("utf-8")

    # Everything is stored, not deflated: the WARC files must be (the specification), and the
    # rest is small.
    with zipfile.ZipFile(final, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as zf:
        for arc, path in members:
            zf.write(path, arc)
        zf.writestr("datapackage.json", package_bytes)
        zf.writestr("datapackage-digest.json", digest_bytes)
