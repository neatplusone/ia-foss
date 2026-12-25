"""Backfill jobs — imports from web.archive.org started from the web app (admin-only there).

One job runs at a time, on a single background thread inside the engine process; the rest wait as
``queued``. State lives in ``web.import_job`` (``source='backfill'``, ``source_ref`` = the site):
``stats`` carries the progress the import page polls.

A restart does not end a job. The file a job is writing (``backfill-*.warc.gz.job-partial``, with
a ``.journal`` beside it saying which capture each record is) is named in ``record_state`` and
kept. When the engine stops in an orderly way the job goes back to ``queued``; when it is killed
the row stays ``running`` and the next start puts it back in the queue (``resume_interrupted``).
Either way the next run cuts the file back to its last whole record (``backfill.salvage_warc``),
fetches only the captures that are not in it, and ``stats.resumed`` says when it carried on. A
job that is cut off ``MAX_RESUMES`` times in a row without a single new record is ``failed``
instead of being tried for ever. Only one process works the queue: the worker holds a Postgres
advisory lock for as long as it lives (``_RunnerLock``).

A job that ran to its end but could not fetch every capture still ends ``done`` (the status
column has no other fitting value), and says so: ``stats.failed`` is how many are missing,
``stats.rate_limited`` whether web.archive.org's rate limit was why, and ``record_state.missing``
lists them (address, timestamp, reason; at most ``MAX_MISSING_KEPT``). ``serialize`` reports
this as ``incomplete`` + ``missing``. If nothing at all could be fetched the job is ``failed``.

The only outbound host is web.archive.org (see ``backfill.py``).
"""

from __future__ import annotations

import datetime as _dt
import json
import logging
import os
import shutil
import threading
import time
from collections.abc import Callable
from pathlib import Path

from sqlalchemy import exc as sa_exc
from sqlalchemy import text
from sqlalchemy.orm import Session
from surt import surt

from . import backfill_repair
from .backfill import (
    BackfillStats,
    CdxRow,
    Stopped,
    Unfetchable,
    WaybackClient,
    estimate,
    fsync_dir,
    parse_target,
    salvage_warc,
    write_warc,
)
from .config import settings
from .exclusions import Rules
from .ids import new_ulid
from .ingest import ingest_stored
from .models import Capture, ImportJob, StorageObject
from .session import get_engine, get_sessionmaker
from .warcstore import WarcStore, WarcStoreError, store_from_settings

log = logging.getLogger(__name__)

COLLECTION = "wayback-import"
MAX_WAITING = 20
ACTIVE = ("queued", "running")
# Missing captures kept on the job, and how many of those each listing of jobs carries.
MAX_MISSING_KEPT = 1000
MAX_MISSING_LISTED = 50

# How many times in a row a job may be cut off by a restart without writing one new record.
MAX_RESUMES = 3
PARTIAL_SUFFIX = ".job-partial"
JOURNAL_SUFFIX = ".journal"

_lock = threading.Lock()
_worker: threading.Thread | None = None
_wake = threading.Event()
# Set when the engine is asked to stop: the running job goes back to the queue, nothing new starts.
_shutdown = threading.Event()


class Interrupted(Exception):  # noqa: N818 — reads as what it is
    """The engine is stopping: leave the job (and its file) for the next start to carry on."""


class LostQueue(Exception):  # noqa: N818
    """This process no longer holds the queue (see ``_RunnerLock``): stop without touching the job."""


class _RunnerLock:
    """One process works the queue. Whoever holds this Postgres advisory lock (a session lock on a
    connection kept for the purpose) is that process; it is released when the process dies."""

    KEY = (0x49414653, 1)  # "IAFS", backfill queue

    def __init__(self) -> None:
        self._conn = None
        self._checked = 0.0
        self._guard = threading.Lock()
        # Goes up each time the lock is taken anew. Work begun under an earlier number must stop:
        # in between, another process may have held the queue and taken that work over.
        self.generation = 0

    def ensure(self, *, max_age: float = 0.0) -> bool:
        """True while this process holds the lock; takes it when it is free."""
        with self._guard:
            if self._conn is not None and time.monotonic() - self._checked < max_age:
                return True
            a, b = self.KEY
            try:
                if self._conn is not None:
                    held = self._conn.execute(
                        text(
                            "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted "
                            "AND pid = pg_backend_pid() AND classid = :a AND objid = :b"
                        ),
                        {"a": a, "b": b},
                    ).scalar()
                    if held:
                        self._checked = time.monotonic()
                        return True
                    self._drop()
            except Exception:  # noqa: BLE001 — the connection is gone, and the lock with it
                self._drop()
            try:
                engine = get_engine()
                if engine.dialect.name != "postgresql":
                    return True
                conn = engine.connect().execution_options(isolation_level="AUTOCOMMIT")
                if conn.execute(text("SELECT pg_try_advisory_lock(:a, :b)"), {"a": a, "b": b}).scalar():
                    self._conn = conn
                    self._checked = time.monotonic()
                    self.generation += 1
                    return True
                conn.close()
            except Exception:  # noqa: BLE001
                log.exception("could not ask for the backfill queue lock")
            return False

    def _drop(self) -> None:
        conn, self._conn = self._conn, None
        if conn is not None:
            try:
                # Really closed, not handed back to the pool: the lock lives on the connection.
                conn.invalidate()
                conn.close()
            except Exception:  # noqa: BLE001
                pass

    def release(self) -> None:
        with self._guard:
            self._drop()


_runner_lock = _RunnerLock()


class OverBudget(Exception):
    """The import would exceed a configured size limit or leave too little free disk.
    ``stats``: what to record on the job besides the reason (e.g. ``over_limit`` for the capture
    count, which the person who started it may then choose to go past)."""

    def __init__(self, message: str, **stats) -> None:
        super().__init__(message)
        self.stats = stats


class JobError(Exception):
    """A request that cannot be honoured; ``status`` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def serialize(job: ImportJob) -> dict:
    stats = dict(job.stats or {})
    cursor = job.source_cursor or {}
    missing = list((job.record_state or {}).get("missing") or [])
    return {
        "id": job.id,
        "site": job.source_ref,
        "from": cursor.get("from"),
        "to": cursor.get("to"),
        # Started past the per-import capture limit on purpose: starting it again does the same.
        "anyway": bool(cursor.get("anyway")),
        "status": job.status,
        "created": job.created_at.astimezone(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "updated": job.updated_at.astimezone(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "stats": stats,
        # When it last carried on by itself after a restart (RFC 3339), or None.
        "resumed": stats.get("resumed"),
        # Finished, but not everything could be fetched: starting it again fetches only the rest.
        "incomplete": job.status == "done" and bool(stats.get("failed")),
        "missing": missing[:MAX_MISSING_LISTED],
    }


def list_jobs(session: Session, limit: int = 25) -> list[dict]:
    rows = (
        session.query(ImportJob)
        .filter(ImportJob.source == "backfill")
        .order_by(ImportJob.created_at.desc())
        .limit(limit)
        .all()
    )
    return [serialize(j) for j in rows]


def create_job(
    session: Session,
    raw_site: str,
    from_ts: str | None,
    to_ts: str | None,
    *,
    anyway: bool = False,
) -> dict:
    """Queue an import. ``anyway``: the person was told it is over the per-import capture limit
    and chose to import it all the same (the size limit and the free-disk check still apply)."""
    try:
        site = parse_target(raw_site).label
    except ValueError as exc:
        raise JobError("Enter a site or address, e.g. example.com") from exc
    if not settings.warc_store_dir:
        raise JobError("This archive has no WARC store configured, so it cannot import.", 409)
    active = (
        session.query(ImportJob)
        .filter(ImportJob.source == "backfill", ImportJob.status.in_(ACTIVE))
        .all()
    )
    if any(j.source_ref == site for j in active):
        raise JobError(f"An import of {site} is already waiting or running.", 409)
    if len(active) >= MAX_WAITING:
        raise JobError("Too many imports are waiting; try again when some have finished.", 429)
    job = ImportJob(
        id=new_ulid(),
        source="backfill",
        source_ref=site,
        status="queued",
        source_cursor={"from": from_ts, "to": to_ts, **({"anyway": True} if anyway else {})},
        stats={},
    )
    session.add(job)
    session.commit()
    ensure_worker()
    return serialize(job)


def cancel_job(session: Session, job_id: str) -> dict:
    job = session.get(ImportJob, job_id)
    if job is None or job.source != "backfill":
        raise JobError("No such import.", 404)
    job = session.query(ImportJob).filter_by(id=job_id).with_for_update().one()
    if job.status in ACTIVE:
        job.status = "canceled"
        job.updated_at = _dt.datetime.now(_dt.UTC)
        session.commit()
    return serialize(job)


# Reasons a capture is missing that asking again cannot change: web.archive.org lists it but does
# not serve it, it is over the size this archive imports, or its address is excluded here.
NOT_TO_BE_HAD = frozenset({
    "web.archive.org does not hand out this capture",
    "larger than this archive imports",
    "excluded from this archive",
})

FINISHED = ("done", "failed", "canceled")


def clear_finished(session: Session, ids: list[str] | None = None) -> int:
    """Forget imports that have ended (all of them, or only those in ``ids``); how many went.

    Only the record of the import goes: what it brought in stays in the archive. An import that
    ended early may have left a half-written file to carry on from — that is removed with it, as
    nothing could use it any more. Imports waiting or running are never touched.
    """
    query = session.query(ImportJob).filter(
        ImportJob.source == "backfill", ImportJob.status.in_(FINISHED)
    )
    if ids is not None:
        if not ids:
            return 0
        query = query.filter(ImportJob.id.in_(ids))
    jobs = query.with_for_update(skip_locked=True).all()
    store = Path(settings.warc_store_dir) if settings.warc_store_dir else None
    for job in jobs:
        name = (job.record_state or {}).get("partial")
        if store is not None and isinstance(name, str) and name.endswith(PARTIAL_SUFFIX):
            partial, journal, _final = _files(store, name)
            _remove(partial, journal)
        session.delete(job)
    session.commit()
    return len(jobs)


def _save(session: Session, job: ImportJob, **stats) -> None:
    job.stats = {**(job.stats or {}), **stats}
    job.updated_at = _dt.datetime.now(_dt.UTC)
    session.commit()


def _now() -> str:
    return _dt.datetime.now(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _files(store: Path, name: str) -> tuple[Path, Path, Path]:
    """The partial file a job writes, its journal, and the name it is published under."""
    partial = store / Path(name).name
    return partial, partial.with_name(partial.name + JOURNAL_SUFFIX), partial.with_name(
        partial.name.removesuffix(PARTIAL_SUFFIX)
    )


def _remove(*paths: Path) -> None:
    for p in paths:
        p.unlink(missing_ok=True)
        p.with_name(p.name + ".tmp").unlink(missing_ok=True)


def _keep(session: Session, job: ImportJob, **state) -> None:
    job.record_state = {**(job.record_state or {}), **state}
    job.updated_at = _dt.datetime.now(_dt.UTC)
    session.commit()


def _end_unless_stopped(session: Session, job_id: str, status: str, **stats) -> str:
    """Record how a job ended, unless a person stopped it meanwhile (that is never overwritten).
    The row lock makes this and a concurrent cancel see each other."""
    session.rollback()
    job = (
        session.query(ImportJob).filter_by(id=job_id).populate_existing().with_for_update().one_or_none()
    )
    if job is None:
        return "missing"
    if job.status != "running":
        if job.status == "canceled":
            _save(session, job, phase="canceled")
        session.commit()
        return job.status
    job.status = status
    _save(session, job, **stats)
    return status


def run_job(
    job_id: str,
    *,
    client_factory: Callable[[], WaybackClient] = lambda: WaybackClient(delay=1.0),
    out_dir: str | None = None,
    still_runner: Callable[[], bool] = lambda: True,
) -> str:
    """Run one job to completion on the calling thread; returns its final status.

    ``queued`` is returned when the engine is stopping: the job waits, with what it has written,
    for the next start. ``still_runner`` is asked now and then whether this process still owns
    the queue; if not the run stops at once and leaves the job alone (returns ``lost``).
    """
    with get_sessionmaker()() as session:
        claimed = (
            session.query(ImportJob)
            .filter(ImportJob.id == job_id, ImportJob.status == "queued")
            .update({"status": "running"}, synchronize_session=False)
        )
        session.commit()
        job = session.get(ImportJob, job_id)
        if job is None or claimed != 1:
            return job.status if job else "missing"
        session.refresh(job)
        _save(session, job, phase="listing", waiting_until=None)
        site = job.source_ref or ""
        cursor = job.source_cursor or {}
        client: WaybackClient | None = None
        store = Path(out_dir or settings.warc_store_dir or "")
        # The files of this run. ``keep_files``: leave them for the next start to carry on with.
        partial: Path | None = None
        journal: Path | None = None
        keep_files = False

        def should_stop() -> bool:
            if _shutdown.is_set():
                raise Interrupted
            if not still_runner():
                raise LostQueue
            session.refresh(job)
            return job.status != "running"

        def pause(seconds: float) -> None:
            """A back-off wait asked for by web.archive.org: shown on the job, and cancellable."""
            until = _dt.datetime.now(_dt.UTC) + _dt.timedelta(seconds=seconds)
            _save(session, job, waiting_until=until.strftime("%Y-%m-%dT%H:%M:%SZ"))
            end = time.monotonic() + seconds
            while (left := end - time.monotonic()) > 0:
                if should_stop():
                    raise Stopped
                time.sleep(min(2.0, left))
            _save(session, job, waiting_until=None)

        try:
            client = client_factory()
            client.pause = pause
            target = parse_target(site)
            name = (job.record_state or {}).get("partial")
            if name:
                partial, journal, final = _files(store, name)
                done = _already_published(session, job, partial, final)
                if done is not None:
                    return done
            if partial is None:
                # What earlier imports of this site stored wrongly is fetched again by this one.
                _save(session, job, phase="checking")
                backfill_repair.replace_refetched(session, target)  # left by a run cut off
                backfill_repair.check(
                    session, store_from_settings(), target,
                    progress=lambda done, total: _save(session, job, checked=done, to_check=total),
                    should_stop=should_stop,
                )
                if should_stop():
                    raise Stopped
                _save(session, job, phase="listing")
            listed = client.cdx(target, cursor.get("from"), cursor.get("to"))
            rows = _not_yet_held(session, listed)
            # What a run cut off by a restart had written: whole records only (see salvage_warc).
            kept: list[dict] = []
            if partial is not None and journal is not None:
                salvaged = salvage_warc(partial, journal) if partial.exists() else None
                if salvaged is None:
                    _remove(partial, journal)
                    partial = journal = None
                elif not _all_listed(salvaged, rows):
                    # Something in the file is no longer wanted (excluded meanwhile, or held by
                    # now): a file is never published with a record nobody asked for, and a WARC
                    # cannot lose a record from its middle. Start it again from nothing.
                    _remove(partial, journal)
                    partial = journal = None
                else:
                    kept = salvaged
            est = estimate(rows)
            _save(
                session, job, phase="downloading", captures=est.captures, to_fetch=est.to_fetch,
                already=len(listed) - len(rows), done=0, responses=0, revisits=0, failed=0, bytes=0,
            )
            if not rows and not kept:
                return _end_unless_stopped(session, job_id, "done", phase="finished", indexed=0)
            if est.captures > settings.backfill_max_captures and not cursor.get("anyway"):
                raise OverBudget(
                    f"{est.captures:,} captures is over this archive's limit of "
                    f"{settings.backfill_max_captures:,} per import. Narrow the date range or path, "
                    "or import them anyway.",
                    over_limit=True,
                )

            store.mkdir(parents=True, exist_ok=True)
            if partial is None or journal is None:
                # Microseconds: a stored file is never overwritten, so names must not repeat.
                stamp = _dt.datetime.now(_dt.UTC).strftime("%Y%m%d%H%M%S%f")
                # ".job-partial": distinct from the command-line importer's ".partial", so the
                # startup clean-up below can never remove a file that tool is still writing.
                name = f"backfill-{target.slug}-{stamp}.warc.gz{PARTIAL_SUFFIX}"
                partial, journal, final = _files(store, name)
                # On the job before the first byte exists, so a restart always finds the file.
                _keep(session, job, partial=name, kept=0)
            else:
                _keep(session, job, kept=len(kept))
            last = {"n": -1}

            def sync() -> None:
                """What has been written is on the disk before the job says so."""
                for handle in (fh, jh):
                    handle.flush()
                    os.fsync(handle.fileno())

            def progress(done: int, st: BackfillStats) -> None:
                # Size limits are checked on EVERY row, not only when progress is saved.
                if st.bytes > settings.backfill_max_bytes:
                    raise OverBudget(
                        f"Stopped at {st.bytes // 1024**2:,} MB: over this archive's limit of "
                        f"{settings.backfill_max_bytes // 1024**2:,} MB per import."
                    )
                if done % 20 == 0 and shutil.disk_usage(store).free < settings.backfill_min_free_bytes:
                    raise OverBudget("Stopped: the archive's disk is nearly full.")
                if done == last["n"] or (done % 5 and done != est.captures):
                    return
                last["n"] = done
                sync()
                _save(
                    session, job, done=done, responses=st.responses, revisits=st.revisits,
                    failed=st.failed, bytes=st.bytes,
                )


            # An import can run for hours: re-read the exclusions about twice a minute, so an
            # address excluded meanwhile is not fetched (it is counted with the failed rows).
            rules = {"at": time.monotonic(), "set": Rules(session)}

            def fetch(row: CdxRow):
                if time.monotonic() - rules["at"] > 30:
                    rules.update(at=time.monotonic(), set=Rules(session))
                if rules["set"].refuses(row.original):
                    raise Unfetchable("excluded from this archive")
                return client.fetch(row)

            def wrote(entry: dict) -> None:
                jh.write(json.dumps(entry, separators=(",", ":")) + "\n")
                jh.flush()

            with open(partial, "ab") as fh, open(journal, "a", encoding="utf-8") as jh:
                fsync_dir(store)
                try:
                    stats = write_warc(
                        rows, fetch, fh, progress=progress, should_stop=should_stop,
                        kept=kept, wrote=wrote,
                    )
                finally:
                    sync()
            # Cancelled while the last capture was downloading: publish nothing.
            if should_stop():
                raise Stopped
            # Which captures are missing, and why: kept whatever happens next.
            if stats.missing:
                _keep(
                    session, job, missing=stats.missing[:MAX_MISSING_KEPT],
                    missing_total=len(stats.missing),
                )
            # Misses that asking again cannot change (see NOT_TO_BE_HAD).
            unavailable = sum(1 for m in stats.missing if m.get("why") in NOT_TO_BE_HAD)
            _save(session, job, unavailable=unavailable)
            if (
                stats.responses + stats.revisits == 0
                and len(listed) > len(rows)
                and unavailable == stats.failed
            ):
                # Asked again for what was missing, and none of it can be had: the site is here as
                # far as it can be. That is an import that finished, not one that went wrong.
                return _end_unless_stopped(
                    session, job_id, "done", phase="finished", done=est.captures,
                    failed=stats.failed, rate_limited=False, indexed=0,
                )
            if stats.responses + stats.revisits == 0:
                # Nothing was fetched, so there is nothing to keep: say so instead of "done".
                return _end_unless_stopped(
                    session, job_id, "failed", phase="failed", done=est.captures,
                    failed=stats.failed, rate_limited=stats.rate_limited,
                    error=(
                        "web.archive.org kept asking to slow down, so nothing could be fetched. "
                        "Try again later."
                        if stats.rate_limited
                        else "None of the captures could be fetched."
                    ),
                )
            _save(
                session, job, phase="indexing", done=est.captures, responses=stats.responses,
                revisits=stats.revisits, failed=stats.failed, bytes=stats.bytes,
                rate_limited=stats.rate_limited,
            )
            # From here a restart finds the file under its final name (see _already_published).
            keep_files = True
            # Stored first, indexed second (ingest_stored); a failure removes the file again.
            try:
                partial.rename(final)
                fsync_dir(store)
                ing = ingest_stored(
                    session, final, collection_slug=COLLECTION, visibility="public", source="backfill",
                    remove_local=True,
                )
            except Exception:
                keep_files = False
                raise
            keep_files = False
            return _finish_published(session, job_id, final, indexed=ing.captures_written)
        except Stopped:
            session.rollback()
            _save(session, job, phase="canceled")
            return "canceled"
        except Interrupted:
            # The engine is stopping. Back in the queue, with the file: the next start carries on.
            session.rollback()
            row = (
                session.query(ImportJob).filter_by(id=job_id).populate_existing()
                .with_for_update().one_or_none()
            )
            if row is None or row.status != "running":
                if row is not None and row.status == "canceled":
                    _save(session, row, phase="canceled")  # stopped by a person: stays stopped
                session.commit()
                return row.status if row else "missing"
            row.status = "queued"
            _save(session, row, phase="queued", waiting_until=None, resumed=_now())
            keep_files = True
            return "queued"
        except LostQueue:
            # Another process works the queue now, and may be running this very job.
            log.error("backfill job %s stopped here: this process no longer holds the queue", job_id)
            session.rollback()
            keep_files = True
            return "lost"
        except (sa_exc.TimeoutError, sa_exc.OperationalError):
            # The database was busy (every connection in use) or briefly out of reach. Not a
            # reason to fail the import: the job stays ``running`` with its file, and the worker
            # puts it back in the queue to carry on (resume_interrupted, with its guard).
            log.warning("backfill job %s paused: the database was busy", job_id, exc_info=True)
            try:
                session.rollback()
            except Exception:  # noqa: BLE001
                pass
            keep_files = True
            return "busy"
        except OverBudget as exc:
            return _end_unless_stopped(
                session, job_id, "failed", phase="failed", error=str(exc), **exc.stats
            )
        except Exception as exc:  # noqa: BLE001 — a job must always end in a recorded state
            log.exception("backfill job %s failed", job_id)
            return _end_unless_stopped(
                session, job_id, "failed", phase="failed", error=str(exc)[:300]
            )
        finally:
            if client is not None:
                client.close()
            if not keep_files and partial is not None and journal is not None:
                _remove(partial, journal)


def _all_listed(kept: list[dict], rows: list[CdxRow]) -> bool:
    """Whether every record a cut-off run wrote is still one this run would write: matched one
    to one against the captures now to be fetched."""
    wanted: dict[tuple, int] = {}
    for r in rows:
        key = (r.urlkey, r.timestamp, r.original, r.digest, r.statuscode)
        wanted[key] = wanted.get(key, 0) + 1
    for e in kept:
        key = (e["k"], e["ts"], e["u"], e["d"], e["s"])
        if not wanted.get(key):
            return False
        wanted[key] -= 1
    return True


def _finish_published(session: Session, job_id: str, final: Path, *, indexed: int) -> str:
    """The file is stored and indexed: say so on the job — unless it was cancelled meanwhile, in
    which case what was just published is taken back. The row lock makes the final status change
    and a concurrent cancel see each other."""
    session.expire_all()
    job = session.query(ImportJob).filter_by(id=job_id).with_for_update().one()
    _remove(final.with_name(final.name + PARTIAL_SUFFIX + JOURNAL_SUFFIX))
    if job.status != "running":
        _discard(session, final)
        _save(session, job, phase="canceled")
        return "canceled"
    job.status = "done"
    _save(session, job, phase="finished", indexed=indexed, warc=final.name)
    # What this import fetched again in place of captures stored wrongly before: the old ones go.
    target = parse_target(job.source_ref or "")
    repaired = backfill_repair.replace_refetched(session, target)
    if repaired:
        _save(session, job, repaired=repaired)
    return "done"


def _already_published(session: Session, job: ImportJob, partial: Path, final: Path) -> str | None:
    """A job cut off between giving its file its final name and saying it is done.

    Indexing is one transaction that ends with the file on record (``StorageObject``). If that
    is there, the import is in fact finished: say so, and return ``done``. If not, nothing of
    the file is in the index: take it back to being the partial file and return ``None``, so the
    run carries on as after any other restart.
    """
    if partial.exists():
        return None
    indexed = session.query(StorageObject).filter_by(storage_key=final.name).one_or_none()
    store = store_from_settings()
    remote = store is not None and not store.keeps_local
    if indexed is not None:
        if remote:
            final.unlink(missing_ok=True)  # the bucket holds it
        count = session.query(Capture).filter(Capture.source_record_ref == str(final)).count()
        return _finish_published(session, job.id, final, indexed=count)
    if not final.exists():
        return None  # nothing was written yet, or it is gone: start from nothing
    if remote and store is not None:
        try:
            store.delete(final.name)  # uploaded but never indexed: nothing refers to it
        except WarcStoreError:
            log.exception("could not remove %s from the WARC store", final.name)
    final.rename(partial)
    fsync_dir(partial.parent)
    return None


def _discard(session: Session, warc: Path) -> None:
    """Undo a finished ingest of ``warc``: its capture rows, its storage object, and the file."""
    session.query(Capture).filter(Capture.source_record_ref == str(warc)).delete(
        synchronize_session=False
    )
    session.query(StorageObject).filter(StorageObject.storage_key == warc.name).delete(
        synchronize_session=False
    )
    session.commit()
    _drop_file(store_from_settings(), warc)


def _drop_file(store: WarcStore | None, warc: Path) -> None:
    """Remove a WARC from the store and from the local directory; never raises."""
    try:
        if store is not None:
            store.delete(warc.name)
    except WarcStoreError:
        log.exception("could not remove %s from the WARC store", warc.name)
    warc.unlink(missing_ok=True)


def _not_yet_held(session: Session, rows: list[CdxRow]) -> list[CdxRow]:
    """Drop captures this archive already holds (same URL key and timestamp), so starting the same
    import twice — or widening a date range — never duplicates a capture.

    A capture marked to be fetched again (``backfill_repair``) is not held: its row is kept, by
    its exact address, unless a good capture of that same address and moment is here already.
    (Two captures can share a key and a moment, such as ``/a`` redirecting to ``/a/``: a good
    one of them does not stand in for a wrongly stored other.)"""
    if not rows:
        return rows
    keys = {surt(r.original) for r in rows}
    held: set[tuple[str, str]] = set()
    good: set[tuple[str, str, str]] = set()
    again: set[tuple[str, str, str]] = set()
    key_list = sorted(keys)
    for i in range(0, len(key_list), 500):
        chunk = key_list[i : i + 500]
        for key, ts, url, prov in session.query(
            Capture.urlkey, Capture.timestamp, Capture.original_url, Capture.provenance
        ).filter(Capture.urlkey.in_(chunk)):
            if prov and backfill_repair.REFETCH in prov:
                again.add((key, ts, url))
            else:
                held.add((key, ts))
                good.add((key, ts, url))

    def wanted(r: CdxRow) -> bool:
        key = (surt(r.original), r.timestamp)
        if (*key, r.original) in again:
            return (*key, r.original) not in good
        return key not in held

    # Nor anything an active exclusion covers: an excluded address is not fetched again.
    rules = Rules(session)
    return [r for r in rows if wanted(r) and not rules.refuses(r.original)]


def resume_interrupted() -> None:
    """Put jobs cut off by a restart back in the queue. Only the process that holds the queue
    calls this, between jobs: nothing is running then, so a ``running`` row was cut off.

    Guard against a job that keeps taking the engine down: each time a job is cut off without
    one new whole record in its file since it last carried on counts; after ``MAX_RESUMES`` in a
    row it is failed and its file removed. A run that got further starts the count again.
    """
    store = Path(settings.warc_store_dir) if settings.warc_store_dir else None
    with get_sessionmaker()() as session:
        cut_off = (
            session.query(ImportJob)
            .filter(ImportJob.source == "backfill", ImportJob.status == "running")
            .populate_existing()
            .with_for_update()
            .all()
        )
        for job in cut_off:
            state = dict(job.record_state or {})
            name = state.get("partial")
            kept_now = 0
            if store is not None and name:
                partial, journal, final = _files(store, name)
                # Cut off after its file was indexed: it is finished, whatever the count says.
                # (Named but not indexed: it becomes the partial file again, and is counted.)
                if _already_published(session, job, partial, final) is not None:
                    continue
                if partial.exists():
                    kept_now = len(salvage_warc(partial, journal) or [])
            further = kept_now > int(state.get("kept") or 0)
            in_a_row = 1 if further else int(state.get("resumes_in_a_row") or 0) + 1
            if in_a_row > MAX_RESUMES:
                job.status = "failed"
                _save(
                    session, job, phase="failed", waiting_until=None,
                    error=(
                        f"Cut off by a restart {MAX_RESUMES} times in a row without getting "
                        "any further. Start it again."
                    ),
                )
                if store is not None and name:
                    _remove(partial, journal)
                continue
            job.status = "queued"
            job.record_state = {**state, "resumes_in_a_row": in_a_row, "kept": kept_now}
            _save(session, job, phase="queued", waiting_until=None, resumed=_now())
        session.commit()
        # A partial file no waiting job names is never published; remove it so restarts do not
        # slowly fill the store. Only job workers write these and none runs right now.
        if store is not None:
            named = {
                (j.record_state or {}).get("partial")
                for j in session.query(ImportJob)
                .filter(ImportJob.source == "backfill", ImportJob.status.in_(ACTIVE))
                .all()
            }
            for leftover in store.glob(f"backfill-*.warc.gz{PARTIAL_SUFFIX}*"):
                owner = leftover.name.split(PARTIAL_SUFFIX)[0] + PARTIAL_SUFFIX
                if owner not in named:
                    leftover.unlink(missing_ok=True)


def _next_queued() -> str | None:
    with get_sessionmaker()() as session:
        job = (
            session.query(ImportJob)
            .filter(ImportJob.source == "backfill", ImportJob.status == "queued")
            .order_by(ImportJob.created_at.asc())
            .first()
        )
        return job.id if job else None


def _loop() -> None:
    while not _shutdown.is_set():
        job_id = None
        try:
            # Another engine process holds the queue: it does the work; look again later.
            if _runner_lock.ensure():
                resume_interrupted()
                job_id = _next_queued()
        except Exception:  # noqa: BLE001 — keep the worker alive across a database blip
            log.exception("backfill worker could not read the queue")
        if job_id is None:
            _wake.clear()
            if not _shutdown.is_set():
                _wake.wait(timeout=30)
            continue
        held_as = _runner_lock.generation

        def still_runner(held_as: int = held_as) -> bool:
            # Held without a break since this job was begun: a lock lost and taken again is not.
            return _runner_lock.ensure(max_age=5.0) and _runner_lock.generation == held_as

        try:
            if run_job(job_id, still_runner=still_runner) == "busy":
                _shutdown.wait(timeout=15)
        except Exception:  # noqa: BLE001 — the worker outlives anything one job does
            log.exception("backfill job %s ended without its end being recorded", job_id)
            _shutdown.wait(timeout=30)


def ensure_worker() -> None:
    """Start the single worker thread if it is not running, and nudge it."""
    global _worker
    with _lock:
        if _shutdown.is_set():
            return
        if _worker is None or not _worker.is_alive():
            _worker = threading.Thread(target=_loop, name="backfill-worker", daemon=True)
            _worker.start()
    _wake.set()


def startup() -> None:
    """The engine has started: work the queue (again, if this process stopped it before)."""
    _shutdown.clear()
    ensure_worker()


def shutdown(wait: float = 5.0) -> None:
    """The engine is stopping: start nothing new, and let the running job put itself back in the
    queue (it notices before its next capture, and every 2 s while it waits). Waits at most
    ``wait`` seconds; a job still busy then is found ``running`` at the next start and carried
    on from its file all the same."""
    _shutdown.set()
    _wake.set()
    worker = _worker
    if worker is not None and worker.is_alive():
        worker.join(timeout=wait)
    if worker is None or not worker.is_alive():
        _runner_lock.release()
