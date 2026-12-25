"""WARC files kept in items, shown in the web archive (CONTRACT §11.1).

The items service decides whether a file may be shown, and keeps deciding: who uploaded it, whether
the item is still there, public and not taken down, whether the file is locked. It tells this
engine through two calls (``/internal/sources/...`` in app.py):

* ``PUT .../{id}/file`` — the file's bytes, once. They are checked (size, SHA-256, readable as a
  WARC), rewritten one gzip member per record when the file is one long gzip stream (replay must
  be able to start at any record), and kept in the WARC store under ``upload-<sha256>`` (two items
  with the same bytes share the stored file, never the captures).
* ``POST /internal/sources/sync`` — for each file: its generation (a number the items service
  raises at every change), what it wants (``publish`` | ``withdraw`` | ``forget``) and the item's
  visibility.

A worker thread indexes a received file with its pages hidden, then shows them all at once when
the file is still wanted. Every step that changes a source first locks its row and checks it is
still the step that is wanted, so a late upload or a slow indexing run can never bring back
pages that were taken down in the meantime. A shown source must be confirmed by a sync
within ``source_lease_seconds``; the worker hides it otherwise, so when the items service stops
answering, uploaded pages fall out of view instead of staying up after a takedown.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import logging
import os
import secrets
import shutil
import threading
import time
import zipfile
import zlib
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

from sqlalchemy import delete, func, select, text, update
from sqlalchemy.orm import Session
from warcio.archiveiterator import ArchiveIterator
from warcio.exceptions import ArchiveLoadFailed

from .config import settings
from .ids import new_ulid
from .ingest import TooManyRecords, ingest_warc
from .models import Capture, Source, StorageObject
from .session import get_sessionmaker
from .warcstore import WarcStoreError, store_from_settings

logger = logging.getLogger(__name__)

DESIRED = ("publish", "withdraw", "forget")
VISIBILITY = ("public", "unlisted", "private")
MAX_TRIES = 3
COLLECTION = "uploads"
_ID_OK = frozenset("abcdefghijklmnopqrstuvwxyz0123456789-_")


class SourceError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


class Fenced(Exception):
    """The work in hand is no longer wanted (taken down, replaced, or taken over by another run)."""


def _now() -> _dt.datetime:
    return _dt.datetime.now(_dt.UTC)


# Files added straight to the Wayback from the import page (no item behind them) have ids that
# start with this; the items service's ids never do. They are shown until removed, with no lease.
OWN_PREFIX = "file-"


def is_own(source_id: str) -> bool:
    return source_id.startswith(OWN_PREFIX)


def new_own_id() -> str:
    return OWN_PREFIX + new_ulid().lower()


def valid_id(source_id: str) -> bool:
    return 8 <= len(source_id) <= 40 and set(source_id.lower()) <= _ID_OK


def _locked(session: Session, source_id: str) -> Source | None:
    # populate_existing: the row as it is now, not a copy this session read before the lock (a
    # stale "publish" there would undo a withdrawal made in between).
    return (
        session.query(Source)
        .filter(Source.id == source_id)
        .with_for_update()
        .populate_existing()
        .one_or_none()
    )


def _key_lock(session: Session, storage_key: str) -> None:
    """One stored file at a time: taking it into use and throwing it away never cross."""
    session.execute(text("SELECT pg_advisory_xact_lock(hashtext(:k))"), {"k": "warc:" + storage_key})


def _incoming_dir() -> Path:
    if not settings.warc_store_dir:
        raise SourceError("this archive has no place to keep WARC files", 503)
    d = Path(settings.warc_store_dir) / ".incoming"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _public(row: Source) -> dict:
    return {
        "id": row.id,
        "generation": row.generation,
        "state": row.state,
        "stats": row.stats or {},
        "note": row.note,
    }


# --- receiving a file -----------------------------------------------------------------------


def begin_receive(session: Session, source_id: str, generation: int, meta: dict) -> str:
    """Note that a file is on its way for this generation; answers the run token."""
    if not valid_id(source_id):
        raise SourceError("bad source id")
    if meta.get("visibility") not in VISIBILITY:
        raise SourceError("bad visibility")
    row = _locked(session, source_id)
    if row is None:
        row = Source(id=source_id, generation=generation, state="receiving", desired="publish")
        session.add(row)
    else:
        if generation < row.generation:
            raise SourceError("an older request than one already handled", 409)
        if row.desired != "publish" and generation <= row.generation:
            raise SourceError("this file is no longer to be shown", 410)
        if row.state in ("stored", "indexing", "ready", "published") and row.sha256 == meta.get("sha256"):
            raise SourceError("this file is already here", 409)
    token = secrets.token_hex(8)
    row.generation = generation
    row.desired = "publish"
    row.state = "receiving"
    row.visibility = meta["visibility"]
    row.item_identifier = (meta.get("identifier") or "")[:100] or None
    row.filename = (meta.get("filename") or "")[:1024] or None
    row.sha256 = meta.get("sha256")
    row.stats = {"run": token}
    row.note = None
    row.tries = 0
    row.updated_at = _now()
    session.commit()
    return token


def _check_warc(path: Path) -> bool:
    """Read the first records. True when the file must be rewritten one gzip member per record."""
    try:
        seen = 0
        with open(path, "rb") as fh:
            it = ArchiveIterator(fh)
            for rec in it:
                if not str(rec.format or "").startswith("warc"):
                    raise SourceError("this file is not a WARC")
                rec.content_stream().read(1)  # touches the member boundary
                seen += 1
                if seen >= 3:
                    break
        if seen == 0:
            raise SourceError("this file is not a WARC")
        return False
    except ArchiveLoadFailed as exc:
        if "non-chunked gzip" in str(exc):
            return True
        raise SourceError("this file could not be read as a WARC") from exc
    except (OSError, zlib.error, ValueError) as exc:
        raise SourceError("this file could not be read as a WARC") from exc


def _recompress(src: Path) -> Path:
    from warcio.recompressor import Recompressor

    out = src.with_name(src.name + ".re.warc.gz")
    try:
        with open(src, "rb") as stream:
            Recompressor(str(src), str(out)).decompress_and_recompress(stream, str(out))
    except Exception as exc:  # noqa: BLE001 — anything warcio cannot read
        out.unlink(missing_ok=True)
        raise SourceError("this file could not be read as a WARC") from exc
    return out


_EXPAND_FLOOR = 1024**3


def _expansion_limit(size: int) -> int:
    """How much a file of ``size`` bytes may unpack to."""
    return min(settings.upload_max_expanded_bytes, max(_EXPAND_FLOOR, size * settings.upload_max_expansion))


def _check_expansion(path: Path, budget: int) -> int:
    """The file's size once un-gzipped (every gzip member, one after another), read without
    keeping any of it. Refuses the file as soon as that passes ``budget``."""
    too_big = SourceError("this file unpacks to more than this archive takes", 413)
    with open(path, "rb") as fh:
        if fh.read(2) != b"\x1f\x8b":
            size = path.stat().st_size
            if size > budget:
                raise too_big
            return size
        fh.seek(0)
        total = 0
        d = zlib.decompressobj(31)
        try:
            while chunk := fh.read(1 << 20):
                data = chunk
                while data:
                    total += len(d.decompress(data, 1 << 20))
                    if total > budget:
                        raise too_big
                    if d.eof:  # the next gzip member starts right after this one
                        data = d.unused_data
                        d = zlib.decompressobj(31)
                    else:
                        data = d.unconsumed_tail
        except zlib.error as exc:
            raise SourceError("this file could not be read as a WARC") from exc
        return total


def _is_zip(path: Path) -> bool:
    with open(path, "rb") as fh:
        return fh.read(4) == b"PK\x03\x04"


def _unpack_wacz(src: Path) -> Path:
    """A WACZ (a zip made by browser capture tools) → one .warc.gz of all its WARC files.

    Every ``archive/*.warc`` / ``*.warc.gz`` inside is taken, in name order, each as gzip blocks of
    one record (rewritten when it is not already), and they are joined: gzip blocks can follow
    one another, so the result is an ordinary .warc.gz. Nothing in the zip is written under its
    own name, and no more is unpacked than an upload may hold.
    """
    out = src.with_name(src.name + ".wacz.warc.gz")
    part = src.with_name(src.name + ".part.warc")
    budget = settings.upload_max_bytes
    unpacked = _expansion_limit(src.stat().st_size)
    try:
        with zipfile.ZipFile(src) as zf, open(out, "wb") as dest:
            names = sorted(
                i.filename
                for i in zf.infolist()
                if not i.is_dir()
                and i.filename.lower().startswith("archive/")
                and i.filename.lower().endswith((".warc", ".warc.gz"))
            )
            if not names:
                raise SourceError("this WACZ file has no WARC files in it")
            for name in names:
                if zf.getinfo(name).file_size > budget:
                    raise SourceError("this WACZ file holds more than this archive takes", 413)
                budget -= zf.getinfo(name).file_size
                with zf.open(name) as member, open(part, "wb") as fh:
                    shutil.copyfileobj(member, fh, 1 << 20)
                unpacked -= _check_expansion(part, unpacked)
                with open(part, "rb") as fh:
                    gz = fh.read(2) == b"\x1f\x8b"
                piece = _recompress(part) if not gz or _check_warc(part) else part
                if not gz:
                    _check_warc(piece)
                with open(piece, "rb") as fh:
                    shutil.copyfileobj(fh, dest, 1 << 20)
                if piece != part:
                    piece.unlink(missing_ok=True)
        return out
    except zipfile.BadZipFile as exc:
        out.unlink(missing_ok=True)
        raise SourceError("this file could not be read as a WACZ") from exc
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    finally:
        part.unlink(missing_ok=True)


def _sha256_file(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as fh:
        while chunk := fh.read(1 << 20):
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


def finish_receive(session: Session, source_id: str, token: str, tmp: Path) -> dict:
    """The bytes are in ``tmp`` and match what was announced: check, store, queue for indexing."""
    try:
        if _is_zip(tmp):  # a WACZ: its WARC files, joined
            unpacked = _unpack_wacz(tmp)
            tmp.unlink(missing_ok=True)
            tmp = unpacked
        else:
            _check_expansion(tmp, _expansion_limit(tmp.stat().st_size))
        if _check_warc(tmp):
            fixed = _recompress(tmp)
            tmp.unlink(missing_ok=True)
            tmp = fixed
        sha, size = _sha256_file(tmp)
        with open(tmp, "rb") as fh:
            gz = fh.read(2) == b"\x1f\x8b"
        key = f"upload-{sha}.warc{'.gz' if gz else ''}"
        store = store_from_settings()
        if store is None:
            raise SourceError("this archive has no place to keep WARC files", 503)

        _key_lock(session, key)
        row = _locked(session, source_id)
        if (
            row is None
            or (row.stats or {}).get("run") != token
            or row.state != "receiving"
            or row.desired != "publish"
        ):
            session.rollback()
            raise SourceError("this file is no longer wanted", 410)
        obj = session.query(StorageObject).filter_by(storage_key=key).one_or_none()
        if obj is not None and obj.object_sha256 != sha:
            raise SourceError("a different file is stored under this name", 500)
        if obj is None or not store.exists(key):
            if store.keeps_local:
                os.replace(tmp, Path(settings.warc_store_dir) / key)
            else:
                store.put_file(tmp, key)
        if obj is None:
            obj = StorageObject(
                id=new_ulid(),
                storage_key=key,
                object_sha256=sha,
                size=size,
                status="published",
                sealed_at=_now(),
            )
            session.add(obj)
            session.flush()
        row.storage_object_id = obj.id
        row.sha256 = row.sha256 or sha
        row.state = "stored"
        row.updated_at = _now()
        session.commit()
        return _public(row)
    finally:
        tmp.unlink(missing_ok=True)
        wake()


def abandon_receive(session: Session, source_id: str, token: str, note: str) -> None:
    row = _locked(session, source_id)
    if row is not None and (row.stats or {}).get("run") == token and row.state == "receiving":
        row.state = "failed"
        row.note = note[:500]
        row.updated_at = _now()
    session.commit()


# --- telling it what is wanted ----------------------------------------------------------------


def _set_shown(session: Session, row: Source, shown: bool) -> None:
    session.execute(
        update(Capture).where(Capture.source_id == row.id).values(published=shown, visibility=row.visibility)
    )


def list_own(session: Session, limit: int = 100) -> list[dict]:
    """Files added straight to the Wayback, newest first, with how each is getting on. Only those
    kept: one still arriving, or refused as it arrived, is answered to its sender instead."""
    rows = (
        session.query(Source)
        .filter(
            Source.id.like(OWN_PREFIX + "%"),
            Source.desired == "publish",
            Source.storage_object_id.is_not(None),
        )
        .order_by(Source.created_at.desc())
        .limit(limit)
        .all()
    )
    return [
        {
            "id": r.id,
            "filename": r.filename,
            "state": r.state,
            "visibility": r.visibility,
            "pages": (r.stats or {}).get("captures_written"),
            "note": r.note,
            "created": r.created_at.astimezone(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sites": sites_of(session, r.id) if r.state == "published" else [],
        }
        for r in rows
    ]


def remove_own(session: Session, source_id: str) -> None:
    """Take a file added straight to the Wayback out again: its pages go at once, and the worker
    then removes them and (when nothing else uses it) the stored file."""
    if not is_own(source_id):
        raise SourceError("no such file", 404)
    row = _locked(session, source_id)
    if row is None or row.desired != "publish":
        session.rollback()
        raise SourceError("no such file", 404)
    _set_shown(session, row, False)
    row.lease_until = None
    if row.storage_object_id is None and row.state != "receiving":
        session.delete(row)  # nothing was kept for it
    else:
        row.desired = "forget"
        if row.state in ("ready", "published"):
            row.state = "withdrawn"
        row.updated_at = _now()
    session.commit()
    wake()


def sites_of(session: Session, source_id: str, limit: int = 5) -> list[dict]:
    """The sites a file's pages are from, most pages first: ``[{host, pages}]``. Read from at
    most 20,000 of its captures, which is plenty to name the main ones."""
    urls = session.scalars(
        select(Capture.original_url).where(Capture.source_id == source_id).limit(20_000)
    ).all()
    hosts: Counter[str] = Counter()
    for url in urls:
        try:
            host = urlsplit(url).hostname
        except ValueError:
            continue
        if host:
            hosts[host] += 1
    return [{"host": h, "pages": n} for h, n in hosts.most_common(limit)]


def sync(session: Session, rows: list[dict]) -> list[dict]:
    out: list[dict] = []
    lease = _now() + _dt.timedelta(seconds=settings.source_lease_seconds)
    for want in rows[:500]:
        sid = want.get("id") if isinstance(want, dict) else None
        gen = want.get("generation") if isinstance(want, dict) else None
        desired = want.get("desired") if isinstance(want, dict) else None
        vis = want.get("visibility") if isinstance(want, dict) else None
        if (
            not isinstance(sid, str)
            or not valid_id(sid)
            or is_own(sid)
            or not isinstance(gen, int)
            or isinstance(gen, bool)
            or desired not in DESIRED
            or vis not in VISIBILITY
        ):
            out.append({"id": sid, "error": "bad row"})
            continue
        row = _locked(session, sid)
        if row is None:
            if desired == "publish":
                out.append({"id": sid, "generation": gen, "state": "missing"})
            else:
                # Remember it was let go, so a late upload for it is refused.
                session.add(
                    Source(id=sid, generation=gen, state="withdrawn", desired=desired, visibility=vis)
                )
                out.append({"id": sid, "generation": gen, "state": "gone"})
            session.commit()
            continue
        if gen >= row.generation:
            changed_vis = row.visibility != vis
            row.generation, row.desired, row.visibility = gen, desired, vis
            if desired == "publish":
                if row.state in ("ready", "published", "withdrawn") and row.storage_object_id:
                    _set_shown(session, row, True)
                    row.state = "published"
                    row.lease_until = lease
                elif changed_vis:
                    _set_shown(session, row, False)
            else:
                _set_shown(session, row, False)
                row.lease_until = None
                if row.state in ("ready", "published"):
                    row.state = "withdrawn"
                if desired == "forget":
                    wake()  # the worker removes the rows and, when unused, the stored file
            row.updated_at = _now()
        session.commit()
        state = row.state
        if row.desired == "forget" and row.storage_object_id is None and row.state in ("withdrawn", "failed"):
            state = "gone"
        if (
            row.desired == "publish"
            and row.storage_object_id is None
            and row.state in ("failed", "withdrawn")
        ):
            state = "missing"  # the file never arrived whole: the items service may send it again
        out.append({**_public(row), "state": state})
    return out


# --- the worker -----------------------------------------------------------------------------

_wake = threading.Event()
_shutdown = threading.Event()
_worker: threading.Thread | None = None
_lock = threading.Lock()


def wake() -> None:
    _wake.set()


def _local_copy(store, obj: StorageObject) -> tuple[Path, bool]:
    """A path to read the stored file from, and whether it is a temporary copy to delete."""
    if store.keeps_local:
        return Path(settings.warc_store_dir) / obj.storage_key, False
    tmp = _incoming_dir() / f"index-{obj.id}-{secrets.token_hex(4)}"
    with open(tmp, "wb") as fh:
        for chunk in store.iter_range(obj.storage_key, 0, int(obj.size or store.size(obj.storage_key))):
            fh.write(chunk)
    return tmp, True


def _take(session: Session) -> tuple[str, str] | None:
    """Claim one received file to index (or one whose indexing run went quiet)."""
    now = _now()
    row = (
        session.query(Source)
        .filter(
            Source.desired == "publish",
            (Source.state == "stored") | ((Source.state == "indexing") & (Source.worker_until < now)),
        )
        .order_by(Source.updated_at.asc())
        .with_for_update(skip_locked=True)
        .populate_existing()
        .first()
    )
    if row is None:
        session.rollback()
        return None
    token = secrets.token_hex(8)
    row.state = "indexing"
    row.stats = {"run": token}
    row.worker_until = now + _dt.timedelta(minutes=5)
    row.updated_at = now
    session.commit()
    return row.id, token


def _fence_for(session: Session, source_id: str, token: str):
    def fence() -> None:
        # Part of the batch being committed: still this run, still wanted, and alive for 5 more
        # minutes. Anything else and the batch is not written.
        n = session.execute(
            update(Source)
            .where(
                Source.id == source_id,
                Source.state == "indexing",
                Source.desired == "publish",
                Source.stats["run"].astext == token,
            )
            .values(worker_until=_now() + _dt.timedelta(minutes=5))
        ).rowcount
        if n != 1:
            raise Fenced(source_id)

    return fence


def _clear_captures(session: Session, source_id: str) -> None:
    while True:
        ids = [
            c
            for (c,) in session.query(Capture.capture_id)
            .filter(Capture.source_id == source_id)
            .limit(5000)
            .all()
        ]
        if not ids:
            break
        # A revisit row of this source may point at another row of it: unlink first.
        session.execute(update(Capture).where(Capture.capture_id.in_(ids)).values(refers_to_capture_id=None))
        session.execute(
            update(Capture).where(Capture.refers_to_capture_id.in_(ids)).values(refers_to_capture_id=None)
        )
        session.execute(delete(Capture).where(Capture.capture_id.in_(ids)))
        session.commit()


def index_one(session: Session) -> bool:
    """Index one received file, if there is one. True when something was done."""
    taken = _take(session)
    if taken is None:
        return False
    source_id, token = taken
    store = store_from_settings()
    row = session.get(Source, source_id)
    obj = session.get(StorageObject, row.storage_object_id) if row and row.storage_object_id else None
    if store is None or obj is None:
        _fail(session, source_id, token, "the stored file is missing")
        return True
    path, temporary = None, False
    try:
        _clear_captures(session, source_id)
        path, temporary = _local_copy(store, obj)
        row = session.get(Source, source_id)
        stats = ingest_warc(
            session,
            path,
            collection_slug=COLLECTION,
            visibility=row.visibility,
            source="import_warc",
            source_id=source_id,
            source_ref=f"{row.item_identifier or ''}/{row.filename or ''}",
            storage=obj,
            published=False,
            commit_every=2000,
            fence=_fence_for(session, source_id, token),
            max_records=settings.upload_max_records,
        )
    except Fenced:
        session.rollback()
        _clear_captures(session, source_id)
        _let_go(session, source_id, token)
        return True
    except TooManyRecords as exc:
        session.rollback()
        _clear_captures(session, source_id)
        _fail(
            session,
            source_id,
            token,
            f"this file holds more than {exc.limit:,} records, more than this archive takes",
        )
        return True
    except Exception as exc:  # noqa: BLE001 — a file that cannot be indexed is reported, not fatal
        session.rollback()
        logger.warning("indexing uploaded WARC %s failed: %s", source_id, exc)
        _clear_captures(session, source_id)
        _fail(session, source_id, token, f"could not be read as a WARC ({type(exc).__name__})", retry=True)
        return True
    finally:
        if temporary and path is not None:
            path.unlink(missing_ok=True)

    row = _locked(session, source_id)
    if (
        row is None
        or row.state != "indexing"
        or (row.stats or {}).get("run") != token
        or row.desired != "publish"
    ):
        session.rollback()
        _clear_captures(session, source_id)
        _let_go(session, source_id, token)
        return True
    counts = {k: v for k, v in stats.as_dict().items() if isinstance(v, int)}
    row.stats = counts
    row.worker_until = None
    row.updated_at = _now()
    if counts.get("captures_written", 0) == 0:
        row.state = "failed"
        row.note = "no web pages were found in this file"
    else:
        # Asked to be shown at this generation (the fence held to the end): show it now.
        _set_shown(session, row, True)
        row.state = "published"
        # A file added straight to the Wayback has no items service to confirm it: no lease.
        row.lease_until = (
            None if is_own(source_id) else _now() + _dt.timedelta(seconds=settings.source_lease_seconds)
        )
    session.commit()
    return True


def _let_go(session: Session, source_id: str, token: str) -> None:
    """A run that was stopped because the file is no longer wanted: say so (the stored file stays
    until it is forgotten, so showing it again only needs indexing again)."""
    row = _locked(session, source_id)
    if row is not None and (row.stats or {}).get("run") == token and row.state == "indexing":
        row.state = "withdrawn" if row.desired != "publish" else "stored"
        row.stats = None
        row.worker_until = None
        row.updated_at = _now()
    session.commit()


def _fail(session: Session, source_id: str, token: str, note: str, retry: bool = False) -> None:
    row = _locked(session, source_id)
    if row is not None and (row.stats or {}).get("run") == token:
        row.tries = (row.tries or 0) + 1
        row.state = "stored" if retry and row.tries < MAX_TRIES else "failed"
        row.note = note[:500]
        row.worker_until = None
        row.updated_at = _now()
    session.commit()


def sweep(session: Session) -> int:
    """Hide shown sources nobody confirmed in time; let go of forgotten ones. Answers how many."""
    now = _now()
    lapsed = (
        session.query(Source)
        .filter(Source.state == "published", Source.lease_until < now)
        .with_for_update(skip_locked=True)
        .populate_existing()
        .all()
    )
    for row in lapsed:
        _set_shown(session, row, False)
        row.state = "withdrawn"
        row.note = "not confirmed by the items service in time"
        row.updated_at = now
    session.commit()
    done = len(lapsed)
    gone = (
        session.query(Source.id)
        .filter(Source.desired == "forget", Source.storage_object_id.is_not(None))
        .limit(20)
        .all()
    )
    for (sid,) in gone:
        _forget(session, sid)
        done += 1
    return done


def _forget(session: Session, source_id: str) -> None:
    _clear_captures(session, source_id)
    row = _locked(session, source_id)
    if row is None or row.desired != "forget" or row.storage_object_id is None:
        session.rollback()
        return
    obj = session.get(StorageObject, row.storage_object_id)
    row.storage_object_id = None
    row.stats = None
    row.state = "withdrawn"
    row.updated_at = _now()
    session.flush()
    if obj is not None:
        _key_lock(session, obj.storage_key)
        still_used = (
            session.query(Source.id).filter(Source.storage_object_id == obj.id).first()
            or session.query(Capture.capture_id).filter(Capture.warc_segment_id == obj.id).first()
        )
        if not still_used and obj.storage_key.startswith("upload-"):
            key = obj.storage_key
            session.delete(obj)
            session.commit()
            store = store_from_settings()
            if store is not None:
                try:
                    store.delete(key)
                except WarcStoreError:
                    logger.warning("could not delete stored upload %s", key)
            return
    session.commit()


def _loop() -> None:
    maker = get_sessionmaker()
    last_sweep = 0.0
    while not _shutdown.is_set():
        did = False
        try:
            with maker() as session:
                if time.monotonic() - last_sweep > 30:
                    sweep(session)
                    last_sweep = time.monotonic()
                did = index_one(session)
        except Exception:  # noqa: BLE001 — keep the worker alive across a database blip
            logger.exception("source worker")
        if not did:
            _wake.wait(15)
            _wake.clear()


def start_worker() -> None:
    global _worker
    with _lock:
        if _worker is not None and _worker.is_alive():
            return
        _shutdown.clear()
        _worker = threading.Thread(target=_loop, name="source-worker", daemon=True)
        _worker.start()


def stop_worker() -> None:
    _shutdown.set()
    _wake.set()


def counts(session: Session) -> dict:
    return dict(session.query(Source.state, func.count()).group_by(Source.state).all())
