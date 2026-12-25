"""Save Page Now jobs: the page someone asked for and, if they asked, the pages it links to.

Every save started from the web app is a row in ``web.save_job``. Two worker threads inside the
engine work the queue ONE PAGE AT A TIME, always taking the job that has waited longest, so a save
with a hundred linked pages cannot hold up someone who wants a single page.

``pages`` is the ordered list the result shows. One entry::

    {"url": ..., "state": "waiting" | "saved" | "skipped", "reason": why it was skipped,
     "timestamp": 14 digits, "status": HTTP status, "final_url", "resources", "failed", "bytes",
     "notes": [...], "title", "screenshot": bool,
     "warc": file name, "log": save_log id, "tries": n, "after": epoch seconds}   # bookkeeping

The first entry is the page that was asked for. When it is saved and "Save outlinks" was ticked,
the addresses it links to are appended as ``waiting`` (one level: what those pages link to is
never followed), at most ``save_outlinks_max``.

A linked page is saved exactly as a page someone clicked for: the same address checks, the same
exclusions and allow list, the same pauses per site (``savepage.check_pace``), the same size and
time limits per page, one ``save_log`` row and one place in the account's 24-hour allowance, and
it counts toward the account's pace. Pages that have to wait for a site or for the pace are tried
again later; what is still waiting when the time allowed for one save is over is ``skipped`` with
that as the reason.

A restart loses nothing but the page that was being fetched at that moment. Everything else is
in the row. Before a page is fetched its entry gets the file name it will be published under and
a try is counted; at the next start that file is either part of the archive (then the page is
saved, and is not fetched again) or it is not (then it is fetched again, under a new name). A
page that was cut off ``MAX_TRIES`` times is skipped instead of being tried for ever. Only one
engine process works the queue (a Postgres advisory lock, as for imports), and a worker that
finds the lock gone publishes nothing.

Mail is never sent from here. A finished job that asked for mail is ``mail_state = 'due'``; the
web app, which knows the account's address and holds the mail settings, takes it with a lease
(``mail_due``), sends, and reports back (``mail_done``).
"""

from __future__ import annotations

import datetime as _dt
import logging
import shutil
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from sqlalchemy import func, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from . import savepage, shot
from .backfill_jobs import _RunnerLock
from .config import settings
from .exclusions import Rules
from .ids import new_ulid
from .models import Capture, SavedPage, SaveJob, Screenshot, StorageObject
from .savelog import admit_paced, finish_save
from .session import get_sessionmaker
from .warcstore import WarcStoreError, store_from_settings

log = logging.getLogger(__name__)

ACTIVE = ("queued", "running")
WORKERS = 2
# Saves one account may have waiting or running at once, and all accounts together.
MAX_ACTIVE_PER_ACTOR = 3
MAX_ACTIVE_PER_VISITOR = 2
MAX_ACTIVE = 100
# Times a page may be cut off (by a restart) before it is given up.
MAX_TRIES = 3
# Finished jobs are forgotten after this long (the captures and "My web archive" are not).
KEEP_DAYS = 90
# How long a job waits for one of the two places where pages are fetched.
SLOT_SECONDS = 20.0
MAIL_LEASE_MINUTES = 15
MAIL_ATTEMPTS = 5

OUT_OF_TIME = "The time allowed for one save ran out before this page's turn came."
DAILY_LIMIT = "Your limit of saved pages for 24 hours was reached."
STOPPED = "The save was stopped."
CUT_OFF = "This page could not be saved: it was interrupted several times."
FAILED = "The page could not be saved."

_lock = threading.Lock()
_workers: list[threading.Thread] = []
_wake = threading.Event()
_shutdown = threading.Event()
_busy: set[str] = set()
_pick_lock = threading.Lock()
# When a page of each site was last fetched for a job (this process): the pause between two.
_host_last: dict[str, float] = {}
_host_lock = threading.Lock()


class _SaveQueueLock(_RunnerLock):
    # "IAFS", save queue. These locks are per DATABASE, and an install may keep both engines in one
    # database: 1 = website imports (backfill_jobs.py), 2 = item imports (the items service,
    # apps/api/src/import/runnerLock.ts), 3 = this. A number used twice stops one of the queues.
    KEY = (0x49414653, 3)


_runner_lock = _SaveQueueLock()


class JobError(Exception):
    """A request that cannot be honoured; ``status`` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def _utcnow() -> _dt.datetime:
    return _dt.datetime.now(_dt.UTC)


def _iso(t: _dt.datetime | None) -> str | None:
    return t.astimezone(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if t else None


def is_account(actor: str | None) -> bool:
    """An account of the web app, as opposed to a visitor without one."""
    return bool(actor) and not actor.startswith("visitor:")


# --- what the web app is told ---------------------------------------------------

_RESULT_FIELDS = (
    "timestamp", "status", "final_url", "resources", "failed", "bytes", "notes", "title", "screenshot",
)
_PAGE_FIELDS = (
    "url", "state", "reason", "timestamp", "status", "final_url", "resources", "failed", "bytes",
    "notes", "title", "screenshot",
)


def wacz_until(job: SaveJob) -> _dt.datetime | None:
    """Until when this job's packaged copy can be downloaded, or None when there is none."""
    if job.status != "done" or job.finished_at is None:
        return None
    if not any(p.get("state") == "saved" for p in job.pages or []):
        return None
    until = job.finished_at + _dt.timedelta(days=max(0, settings.save_wacz_days))
    return until if until > _utcnow() else None


def serialize(job: SaveJob) -> dict:
    pages = [{k: p[k] for k in _PAGE_FIELDS if k in p} for p in job.pages or []]
    count = lambda state: sum(1 for p in pages if p.get("state") == state)  # noqa: E731
    now = _utcnow()
    until = wacz_until(job)
    return {
        "id": job.id,
        "actor": job.actor,
        "url": job.url,
        "status": job.status,
        "created": _iso(job.created_at),
        "updated": _iso(job.updated_at),
        "finished": _iso(job.finished_at),
        "options": {k: bool(v) for k, v in (job.options or {}).items()},
        "pages": pages,
        "counts": {
            "total": len(pages), "saved": count("saved"), "skipped": count("skipped"),
            "waiting": count("waiting"),
        },
        "error": (job.stats or {}).get("error"),
        "notes": (job.stats or {}).get("notes") or [],
        # Nothing can be fetched before this instant (a pause for a site, or for the pace).
        "waiting_until": _iso(job.not_before) if job.not_before and job.not_before > now else None,
        "mail": {"state": job.mail_state, "note": job.mail_note} if job.mail_state else None,
        "mail_to": job.mail_to,
        "wacz_until": _iso(until),
    }


def get_job(session: Session, job_id: str) -> dict:
    job = session.get(SaveJob, job_id)
    if job is None:
        raise JobError("No such save.", 404)
    return serialize(job)


def capabilities() -> dict:
    """What this engine can do for a save right now (the web app shows only these options)."""
    service = shot.status()
    return {
        "outlinks": settings.save_outlinks_max > 0,
        "outlinks_max": max(0, settings.save_outlinks_max),
        "screenshot": service is not None,
        "ad_blocker": bool(service and service.get("blocker")),
        "wacz_days": max(0, settings.save_wacz_days),
    }


# --- starting and stopping ------------------------------------------------------

def _flag(body: dict, key: str, default: bool = False) -> bool:
    v = body.get(key)
    return v if isinstance(v, bool) else default


def _positive(v: object) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) and v > 0 else None


def create_job(session: Session, body: dict) -> dict:
    """Queue a save of ``body["url"]``. The web app has already decided that this person may
    save at all; everything about the address itself, and every limit, is checked here."""
    url = body.get("url")
    url = url.strip() if isinstance(url, str) else ""
    actor = body.get("actor")
    actor = actor[:255] if isinstance(actor, str) and actor else None
    daily = _positive(body.get("daily_limit"))
    pace = body.get("pace") if isinstance(body.get("pace"), dict) else {}
    pace_count, pace_seconds = _positive(pace.get("count")), _positive(pace.get("seconds"))
    if not settings.warc_store_dir:
        raise JobError("This archive has no place to store captures.", 503)

    # The address: refused now, with the reason, instead of from the queue a moment later.
    try:
        normalised = savepage.resolve_public(url).url
    except savepage.SaveError as exc:
        raise JobError(str(exc), exc.status) from None
    rules = Rules(session)
    if rules.covers(url):
        raise JobError(savepage.EXCLUDED if rules.hidden(url) else savepage.NOT_SAVED, 451)
    if not (rules.allowed(url) or rules.allowed(normalised)):
        raise JobError(savepage.NOT_ON_LIST, 403)
    if savepage.pace_wait(normalised) > 0:
        try:
            savepage.check_pace(normalised)  # says which of the two pauses it is
        except savepage.SaveError as exc:
            raise JobError(str(exc), exc.status) from None
    service = shot.status() if _flag(body, "screenshot") else None
    account = is_account(actor)
    mail_to = body.get("mail_to")
    mail_to = mail_to[:64] if isinstance(mail_to, str) and mail_to and account else None
    options = {
        "save_errors": _flag(body, "save_errors", True),
        "outlinks": _flag(body, "outlinks") and settings.save_outlinks_max > 0,
        "screenshot": service is not None,
        "block_ads": _flag(body, "block_ads", True) and bool(service and service.get("blocker")),
        "keep": _flag(body, "keep") and account,
        "mail": _flag(body, "mail") and mail_to is not None,
        "mail_wacz": _flag(body, "mail_wacz") and mail_to is not None,
    }
    notes: list[str] = []
    if (options["mail"] or options["mail_wacz"]) and settings.save_mail_daily > 0:
        since = _utcnow() - _dt.timedelta(hours=24)
        asked = (
            session.query(func.count(SaveJob.id))
            .filter(SaveJob.actor == actor, SaveJob.created_at >= since, SaveJob.mail_to.isnot(None))
            .scalar()
        )
        if asked >= settings.save_mail_daily:
            options["mail"] = options["mail_wacz"] = False
            notes.append("No email will be sent for this save: you have asked for many today.")
    wants_mail = options["mail"] or options["mail_wacz"]

    # The account's pace and allowance, exactly as for a single save (one step per account).
    entry, used, wait = admit_paced(
        session, actor, url, daily, (pace_count, pace_seconds) if pace_count and pace_seconds else None
    )
    if entry is None and wait > 0:
        raise JobError(
            "You have saved many pages in the last few minutes. Try again shortly.", 429
        )
    if entry is None:
        raise JobError(
            f"You have saved {used} pages in the last 24 hours, which is the limit here. "
            "Try again later.",
            429,
        )
    try:
        # One at a time, so several requests sent at once cannot all slip under the limits.
        session.execute(text("SELECT pg_advisory_xact_lock(hashtextextended('save-job-queue', 0))"))
        active = session.query(SaveJob.actor).filter(SaveJob.status.in_(ACTIVE)).all()
        mine = sum(1 for (a,) in active if a == actor)
        if mine >= (MAX_ACTIVE_PER_ACTOR if account else MAX_ACTIVE_PER_VISITOR):
            raise JobError(
                "Your earlier saves are still running. Try again when one has finished.", 429
            )
        if len(active) >= MAX_ACTIVE:
            raise JobError("Many pages are waiting to be saved right now. Try again shortly.", 429)
        job = SaveJob(
            id=new_ulid(), actor=actor, url=url[:2000], status="queued", options=options,
            limits={
                "daily": daily,
                "pace": [pace_count, pace_seconds] if pace_count and pace_seconds else None,
            },
            pages=[{"url": url[:2000], "state": "waiting", "log": entry}],
            stats={"notes": notes} if notes else {},
            mail_to=mail_to if wants_mail else None,
        )
        session.add(job)
        session.commit()
    except JobError as exc:
        session.rollback()
        finish_save(session, entry, exc.status, note=str(exc))
        raise
    except Exception:
        session.rollback()
        finish_save(session, entry, 500, note="unexpected failure")
        raise
    ensure_workers()
    return serialize(job)


def cancel_job(session: Session, job_id: str) -> dict:
    job = session.query(SaveJob).filter_by(id=job_id).with_for_update().one_or_none()
    if job is None:
        raise JobError("No such save.", 404)
    if job.status in ACTIVE:
        pages = [dict(p) for p in job.pages or []]
        for p in pages:
            if p.get("state") == "waiting":
                p.update(state="skipped", reason=STOPPED)
                # A page that is being fetched right now is written up by the worker that has it
                # (it carries a file name); one that never started gives its place back here.
                if p.get("log") and not p.get("warc"):
                    finish_save(session, p.pop("log"), 499, note="stopped", commit=False)
        job.pages = pages
        job.status = "canceled"
        job.finished_at = job.updated_at = _utcnow()
        job.not_before = None
    session.commit()
    return serialize(job)


# --- "My web archive" -----------------------------------------------------------

def _remember(session: Session, job: SaveJob, page: dict) -> None:
    """Put a saved page on the account's own list (once per address and capture)."""
    if not (job.options or {}).get("keep") or not is_account(job.actor) or not page.get("timestamp"):
        return
    session.execute(
        pg_insert(SavedPage)
        .values(
            id=new_ulid(), actor=job.actor, url=page["url"][:2000], timestamp=page["timestamp"],
            title=(page.get("title") or None), job_id=job.id,
        )
        .on_conflict_do_nothing()
    )


def list_saved(session: Session, actor: str, limit: int = 50, before: str | None = None) -> dict:
    """``actor``'s own list, newest first; ``before`` (an id from the previous page) pages it."""
    limit = max(1, min(limit, 200))
    q = session.query(SavedPage).filter(SavedPage.actor == actor)
    if before:
        q = q.filter(SavedPage.id < before)
    rows = q.order_by(SavedPage.id.desc()).limit(limit + 1).all()
    more = len(rows) > limit
    rows = rows[:limit]
    shots: set[tuple[str, str]] = set()
    if rows:
        stamps = {r.timestamp for r in rows}
        shots = {
            (u, t)
            for u, t in session.query(Screenshot.url, Screenshot.timestamp)
            .filter(Screenshot.timestamp.in_(stamps))
            .all()
        }
    return {
        "pages": [
            {
                "id": r.id, "url": r.url, "timestamp": r.timestamp, "title": r.title,
                "saved": _iso(r.created_at), "screenshot": (r.url, r.timestamp) in shots,
            }
            for r in rows
        ],
        "next": rows[-1].id if more and rows else None,
    }


def remove_saved(session: Session, actor: str, entry_id: str) -> bool:
    """Take one page off ``actor``'s list. The capture itself is not touched."""
    n = (
        session.query(SavedPage)
        .filter(SavedPage.id == entry_id, SavedPage.actor == actor)
        .delete(synchronize_session=False)
    )
    session.commit()
    return n == 1


def forget_account(session: Session, actor: str) -> int:
    """An account is gone: drop its list. Captures stay; they belong to the archive."""
    n = session.query(SavedPage).filter(SavedPage.actor == actor).delete(synchronize_session=False)
    session.commit()
    return n


# --- mail (sent by the web app) -------------------------------------------------

def mail_due(session: Session, limit: int = 1) -> list[dict]:
    """Hand out finished jobs whose mail has not been sent, each with a lease: nobody else is
    given the same job until the lease runs out, and only the holder can report on it."""
    now = _utcnow()
    rows = (
        session.query(SaveJob)
        .filter(
            SaveJob.mail_state == "due",
            (SaveJob.mail_leased_until.is_(None)) | (SaveJob.mail_leased_until < now),
        )
        .order_by(SaveJob.finished_at.asc())
        .limit(max(1, min(limit, 20)))
        .with_for_update(skip_locked=True)
        .all()
    )
    out = []
    for job in rows:
        if job.mail_attempts >= MAIL_ATTEMPTS:
            job.mail_state, job.mail_lease = "dropped", None
            job.mail_note = "The email could not be sent."
            continue
        job.mail_attempts += 1
        job.mail_lease = new_ulid()
        job.mail_leased_until = now + _dt.timedelta(minutes=MAIL_LEASE_MINUTES)
        out.append({**serialize(job), "lease": job.mail_lease})
    session.commit()
    return out


def mail_done(session: Session, job_id: str, lease: str, outcome: str, note: str = "") -> bool:
    """The lease holder says what became of the mail: ``sent``, ``dropped`` (it will never be
    sent; ``note`` says why, in words for the person) or ``retry`` (try again later)."""
    job = session.query(SaveJob).filter_by(id=job_id).with_for_update().one_or_none()
    if job is None or job.mail_state != "due" or not lease or job.mail_lease != lease:
        session.rollback()
        return False
    if outcome == "sent":
        job.mail_state, job.mail_note = "sent", None
    elif outcome == "dropped":
        job.mail_state, job.mail_note = "dropped", (note or "The email could not be sent.")[:300]
    else:
        # Later, and later still each time: 2, 4, 6, 8 minutes.
        job.mail_leased_until = _utcnow() + _dt.timedelta(minutes=2 * job.mail_attempts)
    job.mail_lease = None
    session.commit()
    return True


# --- the worker -----------------------------------------------------------------

def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower().rstrip(".")


def _host_pause(url: str, now: float) -> float:
    """Seconds before another page of this site may be fetched for a job."""
    with _host_lock:
        return max(0.0, settings.save_outlinks_delay - (now - _host_last.get(_host(url), -1e9)))


def _host_fetched(url: str) -> None:
    with _host_lock:
        if len(_host_last) > 20_000:
            _host_last.clear()
        _host_last[_host(url)] = time.monotonic()


def outlinks_of(result: dict, cap: int) -> list[str]:
    """The addresses to save after the page: each once, never the page itself, at most ``cap``."""
    seen = {result.get("url"), result.get("final_url")}
    out: list[str] = []
    for link in result.get("outlinks") or []:
        if len(out) >= cap:
            break
        if not isinstance(link, str) or link in seen or len(link) > savepage.MAX_URL_LEN:
            continue
        seen.add(link)
        out.append(link)
    return out


def _load(session: Session, job_id: str) -> SaveJob | None:
    """The job as it is now, with its row locked until this transaction ends."""
    session.rollback()
    return (
        session.query(SaveJob).filter_by(id=job_id).populate_existing().with_for_update().one_or_none()
    )


def _store(session: Session, job: SaveJob, pages: list[dict], **stats) -> None:
    if job.status not in ACTIVE:
        # Stopped (or ended) meanwhile: nothing is left waiting, whatever this worker last saw.
        for p in pages:
            if p.get("state") == "waiting":
                p.update(state="skipped", reason=STOPPED)
    job.pages = pages
    flag_modified(job, "pages")
    if stats:
        job.stats = {**(job.stats or {}), **stats}
    job.updated_at = _utcnow()
    session.commit()


def _finish(session: Session, job: SaveJob, pages: list[dict], status: str, **stats) -> None:
    job.status = status
    job.finished_at = _utcnow()
    job.not_before = None
    opts = job.options or {}
    if job.mail_to and (opts.get("mail") or opts.get("mail_wacz")):
        job.mail_state = "due"
    _store(session, job, pages, **stats)


def _settle(session: Session, job: SaveJob, pages: list[dict]) -> None:
    """Write the list back; if nothing is waiting any more, the job is done."""
    if job.status in ACTIVE and not any(p.get("state") == "waiting" for p in pages):
        _finish(session, job, pages, "done" if pages and pages[0].get("state") == "saved" else "failed")
    else:
        _store(session, job, pages)


def _queue_links(job: SaveJob, pages: list[dict], result: dict, links: list) -> None:
    """Put the pages the saved page links to in line, and start their time allowance."""
    for link in outlinks_of({**result, "outlinks": links}, settings.save_outlinks_max):
        pages.append({"url": link, "state": "waiting"})
    job.deadline = _utcnow() + _dt.timedelta(seconds=max(0, settings.save_outlinks_seconds))


def _reread(name: str, offset: int | None, length: int | None, url: str) -> tuple[str, list[str]]:
    """The title and the links of a page, read from its stored copy the way they were read when
    it was fetched. ``("", [])`` when it is not a page or cannot be read."""
    import io

    from warcio.archiveiterator import ArchiveIterator

    store = store_from_settings()
    if store is None or offset is None or not length or length > 2 * savepage.MAX_TEXT_BYTES + 65536:
        return "", []
    try:
        raw = store.read_record(name, int(offset), int(length))
        record = next(iter(ArchiveIterator(io.BytesIO(raw))), None)
        if record is None or record.rec_type != "response" or record.http_headers is None:
            return "", []
        got = savepage.Got(
            int(record.http_headers.get_statuscode() or 0),
            list(record.http_headers.headers),
            record.raw_stream.read(savepage.MAX_TEXT_BYTES + 1),
        )
        if "html" not in got.header("content-type").lower():
            return "", []
        found = savepage.read_page(got.text(), url)
        return found.title, found.outlinks
    except Exception:  # noqa: BLE001 — a page that cannot be read again simply has no links
        log.exception("could not read %s again", name)
        return "", []


def _published(session: Session, page: dict) -> dict | None:
    """What a page cut off by a restart had already published under ``page["warc"]``: indexing is
    one transaction that ends with the file on record, so the file being on record means all of
    it is in the archive. Returns the fields of a saved page, or None when nothing was published
    (what is left of the file is then removed)."""
    name = page.get("warc")
    if not name:
        return None
    name = Path(name).name
    obj = session.query(StorageObject).filter_by(storage_key=name).one_or_none()
    if obj is not None:
        rows = (
            session.query(
                Capture.original_url, Capture.timestamp, Capture.status, Capture.warc_offset,
                Capture.warc_record_length,
            )
            .filter(Capture.warc_segment_id == obj.id)
            .order_by(Capture.warc_offset.asc())
            .all()
        )
        if rows:
            last = next((r for r in rows if r[2] is None or not 300 <= r[2] < 400), rows[0])
            title, links = _reread(name, last[3], last[4], last[0])
            pictured = session.query(Screenshot.id).filter_by(storage_key=name).first() is not None
            return {
                "timestamp": rows[0][1], "status": last[2] or 0, "final_url": last[0],
                "resources": max(0, len(rows) - 1), "failed": 0, "bytes": int(obj.size or 0),
                "notes": [], "title": title, "screenshot": pictured, "outlinks": links,
            }
    if settings.warc_store_dir:
        local = Path(settings.warc_store_dir) / name
        store = store_from_settings()
        if obj is None and store is not None and not store.keeps_local:
            try:
                store.delete(name)  # copied to the bucket, never indexed: nothing refers to it
            except WarcStoreError:
                log.exception("could not remove %s from the WARC store", name)
        if obj is None:
            local.unlink(missing_ok=True)
        local.with_name(local.name + ".saving").unlink(missing_ok=True)
    return None


def _step(job_id: str, still_runner=lambda: True) -> None:  # noqa: C901 — one page, start to end
    """Do the next thing for one job: usually, save one page."""
    with get_sessionmaker()() as session:
        job = _load(session, job_id)
        if job is None or job.status not in ACTIVE:
            session.rollback()
            return
        pages = [dict(p) for p in job.pages or []]
        opts = job.options or {}
        now = _utcnow()
        clock = time.monotonic()
        waiting = [i for i, p in enumerate(pages) if p.get("state") == "waiting"]
        if not waiting:
            _finish(session, job, pages, "done" if pages and pages[0].get("state") == "saved" else "failed")
            return
        # Linked pages have a time limit as a whole; the page that was asked for does not.
        if waiting[0] > 0 and job.deadline is not None and now >= job.deadline:
            for i in waiting:
                pages[i].update(state="skipped", reason=OUT_OF_TIME)
            _finish(session, job, pages, "done")
            return

        # Which page: the first whose turn has come. A page that must wait (for its site) lets
        # the next one go first.
        idx = None
        soonest: float | None = None
        epoch = time.time()
        for i in waiting:
            page = pages[i]
            wait = max(0.0, float(page.get("after") or 0) - epoch)
            if wait <= 0 and i > 0:
                wait = max(_host_pause(page["url"], clock), savepage.pace_wait(page["url"], clock))
                if wait > 0:
                    page["after"] = epoch + wait
            if wait <= 0:
                idx = i
                break
            soonest = wait if soonest is None else min(soonest, wait)
        if idx is None:
            job.not_before = now + _dt.timedelta(seconds=min(soonest or 5.0, 60.0))
            _store(session, job, pages)
            return
        page = pages[idx]
        first = idx == 0
        limits = job.limits or {}

        # A page cut off by a restart: published already, or to be fetched again?
        if page.get("warc"):
            done = _published(session, page)
            if done is not None:
                links = done.pop("outlinks", [])
                page.update(state="saved", **done)
                page.pop("after", None)
                # The links were read from the page when it was fetched and lost with the
                # process; they are read again from the stored copy.
                if first and opts.get("outlinks") and len(pages) == 1:
                    _queue_links(job, pages, {"url": page["url"], **done}, links)
                _remember(session, job, page)
                if page.get("log"):
                    finish_save(
                        session, page["log"], 200, timestamp=page["timestamp"], size=page["bytes"],
                        commit=False,
                    )
                _settle(session, job, pages)
                return
            if int(page.get("tries") or 0) >= MAX_TRIES:
                page.update(state="skipped", reason=CUT_OFF)
                if page.get("log"):
                    finish_save(session, page["log"], 500, note="interrupted", commit=False)
                if first:
                    _finish(session, job, pages, "failed", error=CUT_OFF)
                else:
                    _settle(session, job, pages)
                return
            if not first and page.get("log"):
                # The try that was cut off gives its place back; this one is admitted afresh.
                session.commit()
                finish_save(session, page.pop("log"), 500, note="interrupted")
                job = _load(session, job_id)
                if job is None or job.status not in ACTIVE:
                    session.rollback()
                    return

        # The account's pace and allowance, for a linked page exactly as for a click. (The page
        # that was asked for passed both when the job was made.)
        if not first:
            pace = limits.get("pace")
            session.commit()
            entry, _used, wait = admit_paced(
                session, job.actor, page["url"], limits.get("daily"),
                (int(pace[0]), int(pace[1])) if pace else None,
            )
            job = _load(session, job_id)
            if job is None or job.status not in ACTIVE:
                session.rollback()
                if entry:
                    finish_save(session, entry, 499, note="stopped")
                return
            if entry is None and wait > 0:
                job.not_before = _utcnow() + _dt.timedelta(seconds=min(wait, 600.0) + 1)
                _store(session, job, pages)
                return
            if entry is None:
                for i in waiting:
                    if pages[i].get("state") == "waiting":
                        pages[i].update(state="skipped", reason=DAILY_LIMIT)
                _finish(session, job, pages, "done")
                return
            page["log"] = entry

        # On the row before the first byte is fetched, so a restart knows what was under way.
        page["tries"] = int(page.get("tries") or 0) + 1
        page["warc"] = savepage.new_warc_name(page["url"])
        job.status = "running"
        job.not_before = None
        _store(session, job, pages)
        entry = page.get("log")

        def before_publish() -> None:
            if not still_runner():
                raise savepage.Halt
            # Stopped by the person while this page was being fetched: nothing more is published.
            state = session.query(SaveJob.status).filter_by(id=job_id).scalar()
            session.rollback()
            if state not in ACTIVE:
                raise savepage.Halt

        picture = None
        if first and opts.get("screenshot"):
            picture = lambda u: shot.take(u, block_ads=bool(opts.get("block_ads")))  # noqa: E731
        outcome: dict | None = None
        error: savepage.SaveError | None = None
        try:
            _host_fetched(page["url"])
            outcome = savepage.save_page(
                session, page["url"], save_errors=bool(opts.get("save_errors", True)),
                wait_slot=SLOT_SECONDS, warc_name=page["warc"], picture=picture,
                before_publish=before_publish,
            )
        except savepage.Halt:
            session.rollback()
            if entry:
                finish_save(session, entry, 499, note="stopped")
            return
        except savepage.SaveError as exc:
            error = exc
        except Exception:  # noqa: BLE001 — one page going wrong must not take the job with it
            log.exception("save job %s: page %s failed", job_id, page["url"])
            error = savepage.SaveError(FAILED, 500)

        if not still_runner():
            return  # another process works the queue now; it will sort this page out
        job = _load(session, job_id)
        if job is None:
            return
        # The list may have been changed meanwhile only by a stop (waiting -> skipped).
        stopped = job.status not in ACTIVE
        if stopped:
            pages = [dict(p) for p in job.pages or []]
            page = pages[idx]

        if outcome is not None:
            links = outcome.pop("outlinks", [])
            page.update(state="saved", reason=None, **{k: outcome[k] for k in _RESULT_FIELDS})
            page.pop("after", None)
            if first and opts.get("outlinks") and not stopped:
                _queue_links(job, pages, outcome, links)
            _remember(session, job, page)
            if entry:
                finish_save(
                    session, entry, 200, timestamp=page["timestamp"], size=page["bytes"], commit=False
                )
            _settle(session, job, pages)
            return

        assert error is not None  # noqa: S101
        # Its turn had not come after all (the site's pause, or every place was taken): that was
        # not a try, and the page goes back in line. For the page that was asked for, a pause
        # for its site is an answer ("saved a moment ago"), not something to wait out.
        again = (
            error.status == 429 and not stopped
            and (not first or savepage.pace_wait(page["url"]) <= 0)
        )
        if entry and not (again and first):
            finish_save(session, entry, error.status, note=str(error), commit=False)
            page.pop("log", None)
        page.pop("warc", None)
        if stopped:
            page.update(state="skipped", reason=STOPPED)
            _store(session, job, pages)
        elif again:
            wait = max(savepage.pace_wait(page["url"]), 5.0)
            page["after"] = time.time() + wait
            page["tries"] = max(0, int(page.get("tries") or 1) - 1)
            _store(session, job, pages)
        elif first:
            page.update(state="skipped", reason=str(error))
            _finish(session, job, pages, "failed", error=str(error))
        else:
            page.update(state="skipped", reason=str(error))
            _settle(session, job, pages)


def _next_due() -> tuple[str | None, float]:
    """The job whose turn it is (the one served longest ago), marked as being worked on; or how
    long until one could be."""
    with _pick_lock, get_sessionmaker()() as session:
        now = _utcnow()
        rows = (
            session.query(SaveJob.id, SaveJob.not_before)
            .filter(SaveJob.status.in_(ACTIVE))
            .order_by(SaveJob.served_at.asc().nulls_first(), SaveJob.created_at.asc())
            .limit(MAX_ACTIVE + 20)
            .all()
        )
        soonest = 30.0
        for job_id, not_before in rows:
            if job_id in _busy:
                continue
            if not_before is not None and not_before > now:
                soonest = min(soonest, (not_before - now).total_seconds())
                continue
            session.query(SaveJob).filter_by(id=job_id).update(
                {"served_at": now}, synchronize_session=False
            )
            session.commit()
            _busy.add(job_id)
            return job_id, 0.0
        session.rollback()
        return None, max(0.2, soonest)


_housekept = 0.0


def _housekeeping() -> None:
    """Now and then: forget jobs that finished long ago."""
    global _housekept
    if time.monotonic() - _housekept < 3600:
        return
    _housekept = time.monotonic()
    with get_sessionmaker()() as session:
        cutoff = _utcnow() - _dt.timedelta(days=KEEP_DAYS)
        session.query(SaveJob).filter(
            SaveJob.status.notin_(ACTIVE), SaveJob.updated_at < cutoff
        ).delete(synchronize_session=False)
        session.commit()


def sweep_leftovers(max_age: float = 600.0) -> None:
    """Remove what a killed engine left in the store directory: files of saves that were being
    written (never part of the archive) and packaged copies that were being built."""
    if not settings.warc_store_dir:
        return
    store = Path(settings.warc_store_dir)
    now = time.time()
    for pattern in ("save-*.warc.gz.saving", ".wacz-*"):
        for leftover in store.glob(pattern):
            try:
                if now - leftover.stat().st_mtime <= max_age:
                    continue
                if leftover.is_dir():
                    shutil.rmtree(leftover, ignore_errors=True)
                else:
                    leftover.unlink(missing_ok=True)
            except OSError:
                pass


def _loop() -> None:
    while not _shutdown.is_set():
        job_id, wait = None, 5.0
        try:
            # Another engine process holds the queue: it does the work; look again later.
            if _runner_lock.ensure(max_age=5.0):
                _housekeeping()
                job_id, wait = _next_due()
        except Exception:  # noqa: BLE001 — keep the worker alive across a database blip
            log.exception("save worker could not read the queue")
        if job_id is None:
            _wake.clear()
            if not _shutdown.is_set():
                _wake.wait(timeout=min(wait, 5.0))
            continue
        held_as = _runner_lock.generation

        def still_runner(held_as: int = held_as) -> bool:
            return _runner_lock.ensure(max_age=5.0) and _runner_lock.generation == held_as

        try:
            _step(job_id, still_runner)
        except Exception:  # noqa: BLE001 — the worker outlives anything one page does
            log.exception("save job %s: a step ended badly", job_id)
            _shutdown.wait(timeout=5)
        finally:
            _busy.discard(job_id)


def ensure_workers() -> None:
    """Start the worker threads if they are not running, and nudge them."""
    with _lock:
        if _shutdown.is_set():
            return
        _workers[:] = [w for w in _workers if w.is_alive()]
        while len(_workers) < WORKERS:
            worker = threading.Thread(target=_loop, name=f"save-worker-{len(_workers)}", daemon=True)
            worker.start()
            _workers.append(worker)
    _wake.set()


def startup() -> None:
    """The engine has started: clear what a kill left behind and work the queue."""
    _shutdown.clear()
    sweep_leftovers()
    ensure_workers()


def shutdown(wait: float = 5.0) -> None:
    """The engine is stopping: start no new page. A page being fetched right now is either
    finished within ``wait`` seconds or found unfinished at the next start and fetched again."""
    _shutdown.set()
    _wake.set()
    end = time.monotonic() + wait
    for worker in list(_workers):
        worker.join(timeout=max(0.0, end - time.monotonic()))
    if not any(w.is_alive() for w in _workers):
        _runner_lock.release()
