"""The record of save requests (``web.save_log``) and the per-account allowance it carries.

Shared by the one-shot save endpoint (``app.internal_save``) and by save jobs (``savejobs``): every
page that is fetched for someone, whether they clicked for it or it is a page their page links to,
is admitted and recorded here, so one allowance and one pace cover both.
"""

from __future__ import annotations

import datetime as _dt
import logging

from sqlalchemy import and_, or_, text
from sqlalchemy.orm import Session

from .ids import new_ulid
from .models import SaveLog

logger = logging.getLogger(__name__)

SAVE_PENDING = 102  # a save that has been let through and has not finished yet
SAVE_LOG_KEEP_DAYS = 90
SAVE_PENDING_MINUTES = 15


def admit_save(
    session: Session, actor: str | None, url: str, daily: int | None
) -> tuple[str | None, int]:
    """:func:`admit_paced` without a pace: ``(record id or None, saves that already count)``."""
    entry, used, _wait = admit_paced(session, actor, url, daily, None)
    return entry, used


def admit_paced(
    session: Session, actor: str | None, url: str, daily: int | None,
    pace: tuple[int, int] | None,
) -> tuple[str | None, int, float]:
    """Decide whether this save may start and record it as started, in ONE step per account, so
    several requests sent at once cannot all slip under the allowance. Returns the id of the
    record (``None`` when the save may not start), how many saves already count, and how many
    seconds to wait when it is the pace (``pace = (pages, seconds)``) that says no. The pace is
    looked at under the same lock as the record is written, so a burst cannot get ahead of it;
    being told to wait leaves no record.

    What counts: saves that succeeded, and saves still running. A refused or failed save gives
    its place back when it finishes.
    """
    entry = new_ulid()
    used = 0
    try:
        session.rollback()
        if actor and (daily or pace):
            # One at a time per account (released when this transaction ends, just below).
            session.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:k, 0))"), {"k": f"save:{actor}"}
            )
        if actor and pace:
            wait = actor_pace_wait(session, actor, int(pace[0]), int(pace[1]))
            if wait > 0:
                session.rollback()
                return None, 0, wait
        if actor and daily:
            since = _dt.datetime.now(_dt.UTC) - _dt.timedelta(hours=24)
            running_since = _dt.datetime.now(_dt.UTC) - _dt.timedelta(minutes=SAVE_PENDING_MINUTES)
            used = (
                session.query(SaveLog)
                .filter(
                    SaveLog.actor == actor,
                    SaveLog.created_at >= since,
                    or_(
                        SaveLog.outcome == 200,
                        # a running save holds its place, but only for as long as a save can
                        # plausibly run: one cut short by a restart must not cost a day
                        and_(SaveLog.outcome == SAVE_PENDING, SaveLog.created_at >= running_since),
                    ),
                )
                .count()
            )
            if used >= daily:
                # Record the refusal once, not every time someone keeps pressing the button.
                last = (
                    session.query(SaveLog.outcome)
                    .filter(SaveLog.actor == actor)
                    .order_by(SaveLog.created_at.desc(), SaveLog.id.desc())
                    .first()
                )
                if last is None or last[0] != 429:
                    session.add(
                        SaveLog(id=entry, actor=actor, url=url[:2000], outcome=429,
                                note="daily limit reached")
                    )
                session.commit()
                return None, used, 0.0
        session.add(SaveLog(id=entry, actor=actor, url=url[:2000], outcome=SAVE_PENDING))
        session.commit()
    except Exception:
        session.rollback()
        if actor and (daily or pace):
            raise  # an allowance that cannot be checked must not be waved through
        logger.exception("could not record a save request")
    return entry, used, 0.0


def finish_save(
    session: Session,
    entry: str,
    outcome: int,
    *,
    timestamp: object = None,
    size: object = None,
    note: str | None = None,
    commit: bool = True,
) -> None:
    """Write the outcome onto the record. Never lets a record-keeping problem change the answer
    to the save. Now and then, also drops records older than ``SAVE_LOG_KEEP_DAYS``.

    ``commit=False``: as part of the caller's open transaction (a job writes a page's outcome
    and its record together, so neither can be there without the other); the caller commits."""
    values = {
        "outcome": outcome,
        "timestamp": timestamp if isinstance(timestamp, str) and len(timestamp) == 14 else None,
        "bytes": size if isinstance(size, int) else None,
        "note": note[:300] if note else None,
    }
    if not commit:
        try:
            with session.begin_nested():  # a problem here undoes only this, not the caller's work
                session.query(SaveLog).filter(SaveLog.id == entry).update(values)
        except Exception:  # noqa: BLE001 - the save itself already has its answer
            logger.exception("could not record the outcome of a save request")
        return
    try:
        session.rollback()  # a refused save may have left the session mid-transaction
        session.query(SaveLog).filter(SaveLog.id == entry).update(values)
        if entry[-1] in "0123":  # roughly one request in eight
            cutoff = _dt.datetime.now(_dt.UTC) - _dt.timedelta(days=SAVE_LOG_KEEP_DAYS)
            session.query(SaveLog).filter(SaveLog.created_at < cutoff).delete(synchronize_session=False)
        session.commit()
    except Exception:  # noqa: BLE001 - the save itself already has its answer
        session.rollback()
        logger.exception("could not record the outcome of a save request")


def actor_pace_wait(session: Session, actor: str | None, count: int, seconds: int) -> float:
    """Seconds until ``actor`` may have another page fetched, when they are held to ``count``
    pages per ``seconds`` (0 = now). Every page that was fetched for them counts, saved or not:
    a click and a page their page links to cost the same. Refusals (429) do not count, so asking
    again while waiting never pushes the wait further out."""
    if not actor or count <= 0 or seconds <= 0:
        return 0.0
    now = _dt.datetime.now(_dt.UTC)
    rows = (
        session.query(SaveLog.created_at)
        .filter(
            SaveLog.actor == actor,
            SaveLog.created_at >= now - _dt.timedelta(seconds=seconds),
            SaveLog.outcome != 429,
        )
        .order_by(SaveLog.created_at.desc())
        .limit(count)
        .all()
    )
    if len(rows) < count:
        return 0.0
    oldest = rows[-1][0]
    return max(0.0, (oldest + _dt.timedelta(seconds=seconds) - now).total_seconds())
