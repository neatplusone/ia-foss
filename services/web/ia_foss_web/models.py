"""SQLAlchemy 2.0 models for the WEB engine (`web.*`).

Faithful to CONTRACT §3 and the four-identity model (D14′):

* ``payload`` is content-addressed by **sha256 (hex)**, carries ``sha1_b32`` +
  ``length`` for compat lookup. It is NOT a capture.
* ``capture`` is identified by ``capture_id`` (ULID) — the event of observing one
  URL at one instant from one source. It *references* a payload but is never
  identified by it. Dedup keeps every capture row (CONTRACT §2, D14′).
* ``storage_object`` is an immutable WARC segment (whole-object integrity).
* ``backfill_checkpoint`` / ``import_job`` carry import cursors.

Enum domains from the contract are enforced with CHECK constraints (declarative
data integrity, not business logic). Big integers (``length``, ``size``,
``warc_offset``) are stored as BIGINT and serialized as JSON strings at the wire
boundary (CONTRACT §1) — not handled here.
"""

from __future__ import annotations

import datetime as _dt

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import WEB_SCHEMA, Base

# --- Enum domains (CONTRACT §3) -------------------------------------------------
STORAGE_STATUS = ("open", "sealed", "published")
RECORD_TYPE = ("response", "revisit", "resource")
CAPTURE_SOURCE = ("native", "backfill", "import_warc", "import_har", "import_dir")
VISIBILITY = ("public", "unlisted", "private")
EXCLUSION_TYPE = ("surt_prefix", "surt_exact", "capture", "payload")
IMPORT_JOB_STATUS = ("queued", "running", "paused", "done", "failed", "canceled")
SAVE_JOB_STATUS = ("queued", "running", "done", "failed", "canceled")
# A WARC file from an item (CONTRACT §11.1): received, indexed (captures not shown yet), shown,
# taken back, or given up on.
SOURCE_STATE = ("receiving", "stored", "indexing", "ready", "published", "withdrawn", "failed")


def _in(column: str, values: tuple[str, ...], name: str) -> CheckConstraint:
    """Build a ``column IN (...)`` CHECK constraint."""
    rendered = ", ".join(f"'{v}'" for v in values)
    return CheckConstraint(f"{column} IN ({rendered})", name=name)


class Payload(Base):
    """Content-addressed blob (CONTRACT §3, web.payload).

    Keyed by hex SHA-256; ``sha1_b32`` is the compat lookup identity (D14′).
    """

    __tablename__ = "payload"
    __table_args__ = {"schema": WEB_SCHEMA}

    sha256: Mapped[str] = mapped_column(String(64), primary_key=True)  # hex
    sha1_b32: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    length: Mapped[int] = mapped_column(BigInteger, nullable=False)  # bytes (JSON string)
    sniffed_mime: Mapped[str | None] = mapped_column(String(255))
    # 64-bit content SimHash as 16 hex chars (null = non-text payload); drives the Changes grid.
    content_simhash: Mapped[str | None] = mapped_column(String(16))
    first_seen_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    captures: Mapped[list[Capture]] = relationship(back_populates="payload")


class StorageObject(Base):
    """Immutable WARC segment on object storage (CONTRACT §3, web.storage_object)."""

    __tablename__ = "storage_object"
    __table_args__ = (
        _in("status", STORAGE_STATUS, "status"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    storage_key: Mapped[str] = mapped_column(Text, nullable=False)
    object_sha256: Mapped[str | None] = mapped_column(String(64))  # whole-object integrity
    size: Mapped[int | None] = mapped_column(BigInteger)  # bytes (JSON string)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="open")
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    sealed_at: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))

    captures: Mapped[list[Capture]] = relationship(back_populates="warc_segment")


class Collection(Base):
    """WEB engine's own collection (CONTRACT §3) — distinct from an ITEMS collection-item."""

    __tablename__ = "collection"
    __table_args__ = (
        _in("visibility", VISIBILITY, "visibility"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    slug: Mapped[str] = mapped_column(String(255), nullable=False, unique=True)
    visibility: Mapped[str] = mapped_column(String(16), nullable=False, default="public")
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    captures: Mapped[list[Capture]] = relationship(back_populates="web_collection")


class Capture(Base):
    """The capture locator (CONTRACT §3, web.capture).

    Internal record; the public ``/cdx/search/cdx`` projection (CONTRACT §4) is a
    subset of these columns. Revisit rows carry ``refers_to_capture_id`` and have
    a null ``status`` (CONTRACT §4).
    """

    __tablename__ = "capture"
    __table_args__ = (
        _in("record_type", RECORD_TYPE, "record_type"),
        _in("source", CAPTURE_SOURCE, "source"),
        _in("visibility", VISIBILITY, "visibility"),
        Index("ix_capture_urlkey_timestamp", "urlkey", "timestamp"),
        Index("ix_capture_payload_sha256", "payload_sha256"),
        Index("ix_capture_web_collection_id", "web_collection_id"),
        Index("ix_capture_warc_segment_id", "warc_segment_id"),
        Index("ix_capture_source_id", "source_id"),
        {"schema": WEB_SCHEMA},
    )

    capture_id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    urlkey: Mapped[str] = mapped_column(Text, nullable=False)  # SURT (Python-only canon)
    original_url: Mapped[str] = mapped_column(Text, nullable=False)
    timestamp: Mapped[str] = mapped_column(String(14), nullable=False)  # 14-digit UTC key
    orig_datetime: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )  # full precision (WARC-Date)
    http_method: Mapped[str] = mapped_column(String(16), nullable=False, default="GET")
    status: Mapped[int | None] = mapped_column()  # int; null for revisit (CONTRACT §4)
    mime: Mapped[str | None] = mapped_column(String(255))
    redirect_target: Mapped[str | None] = mapped_column(Text)
    record_type: Mapped[str] = mapped_column(String(16), nullable=False, default="response")

    payload_sha256: Mapped[str | None] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.payload.sha256")
    )
    response_headers_digest: Mapped[str | None] = mapped_column(String(80))

    warc_segment_id: Mapped[str | None] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.storage_object.id")
    )
    warc_offset: Mapped[int | None] = mapped_column(BigInteger)  # JSON string at boundary
    # Compressed WARC record size — projected as the public CDX `length` field
    # (CONTRACT §4; part of the internal row's "offset, filename, record_id…").
    warc_record_length: Mapped[int | None] = mapped_column(BigInteger)
    warc_record_id: Mapped[str | None] = mapped_column(String(80))  # urn:uuid:...
    refers_to_capture_id: Mapped[str | None] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.capture.capture_id")
    )  # revisit closure

    source: Mapped[str] = mapped_column(String(16), nullable=False, default="native")
    source_record_ref: Mapped[str | None] = mapped_column(Text)
    provenance: Mapped[dict | None] = mapped_column(JSONB)
    # The item file this capture came from (an uploaded WARC); null for everything else. Its
    # captures are shown, hidden and removed with that file, never by WARC-Record-ID elsewhere.
    source_id: Mapped[str | None] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.source.id", ondelete="CASCADE")
    )

    web_collection_id: Mapped[str] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.collection.id"), nullable=False
    )
    visibility: Mapped[str] = mapped_column(String(16), nullable=False, default="public")
    published: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    payload: Mapped[Payload | None] = relationship(back_populates="captures")
    warc_segment: Mapped[StorageObject | None] = relationship(back_populates="captures")
    web_collection: Mapped[Collection] = relationship(back_populates="captures")
    refers_to: Mapped[Capture | None] = relationship(remote_side=[capture_id])


class Source(Base):
    """A WARC file kept in an item, whose pages the items service asked to show (CONTRACT §11.1).

    The items service decides, again and again, whether the file may be shown (who uploaded it,
    whether the item is still there, public, not locked); this side only follows the newest
    ``generation`` it was told and never an older one. A shown source must be confirmed again
    before ``lease_until``, or its pages are hidden: if the items service stops answering, uploaded
    pages fall out of view rather than staying up after a takedown.
    """

    __tablename__ = "source"
    __table_args__ = (
        _in("state", SOURCE_STATE, "source_state"),
        _in("visibility", VISIBILITY, "source_visibility"),
        Index("ix_source_state", "state"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(40), primary_key=True)  # the items service's id
    generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="receiving")
    desired: Mapped[str] = mapped_column(String(16), nullable=False, default="publish")
    visibility: Mapped[str] = mapped_column(String(16), nullable=False, default="private")
    storage_object_id: Mapped[str | None] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.storage_object.id")
    )
    item_identifier: Mapped[str | None] = mapped_column(String(100))
    filename: Mapped[str | None] = mapped_column(Text)
    sha256: Mapped[str | None] = mapped_column(String(64))  # of the file as the item has it
    stats: Mapped[dict | None] = mapped_column(JSONB)
    note: Mapped[str | None] = mapped_column(Text)
    tries: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    lease_until: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    worker_until: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class Exclusion(Base):
    """Exclusion / darkening rule (CONTRACT §3, D27).

    URL/item exclusion (``surt_*``, ``capture``) is distinct from content-wide
    (``payload``) exclusion — darkening one URL must not auto-darken every
    identical payload.
    """

    __tablename__ = "exclusion"
    __table_args__ = (
        _in("type", EXCLUSION_TYPE, "type"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    type: Mapped[str] = mapped_column(String(16), nullable=False)
    target: Mapped[str] = mapped_column(Text, nullable=False)
    reason: Mapped[str | None] = mapped_column(Text)
    actor: Mapped[str | None] = mapped_column(String(255))
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    audit: Mapped[dict | None] = mapped_column(JSONB)
    # A rule is lifted, never deleted: the record of what was hidden, and when, is kept.
    lifted_at: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    lifted_by: Mapped[str | None] = mapped_column(String(255))


class SaveLog(Base):
    """Who asked for which page to be saved, and what came of it (``web.save_log``).

    Kept apart from the captures themselves: a refused or failed save leaves no capture, yet is
    exactly what the people running a public archive need to see when someone misuses saving.
    ``actor`` is the web app's account id; the address is stored as it was typed, cut to a sane
    length. Rows are only ever added.
    """

    __tablename__ = "save_log"
    __table_args__ = (
        Index("ix_save_log_created_at", "created_at"),
        Index("ix_save_log_actor_created_at", "actor", "created_at"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    actor: Mapped[str | None] = mapped_column(String(255))
    url: Mapped[str] = mapped_column(String(2000), nullable=False)
    # HTTP-style outcome of the save request itself: 200 saved, 4xx refused, 5xx failed.
    outcome: Mapped[int] = mapped_column(Integer, nullable=False)
    timestamp: Mapped[str | None] = mapped_column(String(14))  # of the capture, when saved
    bytes: Mapped[int | None] = mapped_column(BigInteger)
    note: Mapped[str | None] = mapped_column(String(300))  # why it was refused / failed


class SaveJob(Base):
    """One Save Page Now request and the pages saved for it (``web.save_job``).

    A job is the page someone asked for and, when they asked for them, the pages it links to.
    ``pages`` is the ordered list the result page shows: one entry per address with what became of
    it (see ``savejobs.py`` for its shape). ``actor`` is the web app's account id, or its name for
    a visitor without an account; no mail address is ever stored here (``mail_to`` is a keyed hash
    the web app uses to tell that the account's address is still the one that asked).
    """

    __tablename__ = "save_job"
    __table_args__ = (
        _in("status", SAVE_JOB_STATUS, "status"),
        Index("ix_save_job_status_not_before", "status", "not_before"),
        Index("ix_save_job_actor_created_at", "actor", "created_at"),
        Index("ix_save_job_mail_state", "mail_state"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    actor: Mapped[str | None] = mapped_column(String(255))
    url: Mapped[str] = mapped_column(String(2000), nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="queued")
    options: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    limits: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    pages: Mapped[list] = mapped_column(JSONB, nullable=False, default=list)
    stats: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    # Scheduling: not before this instant; least recently served first.
    not_before: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    served_at: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    # Linked pages still waiting at this instant are left out ("ran out of time").
    deadline: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    # Mail: None (none asked for) | due | sent | dropped. The web app sends; see savejobs.py.
    mail_state: Mapped[str | None] = mapped_column(String(16))
    mail_to: Mapped[str | None] = mapped_column(String(64))
    mail_lease: Mapped[str | None] = mapped_column(String(26))
    mail_leased_until: Mapped[_dt.datetime | None] = mapped_column(DateTime(timezone=True))
    mail_attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    mail_note: Mapped[str | None] = mapped_column(String(300))


class SavedPage(Base):
    """A page in someone's own list of pages they saved ("My web archive", ``web.saved_page``).

    Only a pointer to a capture: removing a row takes the page off the list and never touches the
    capture. ``actor`` is the web app's account id and nothing else about the person.
    """

    __tablename__ = "saved_page"
    __table_args__ = (
        Index("ix_saved_page_actor_created_at", "actor", "created_at"),
        Index("uq_saved_page_actor_url_timestamp", "actor", "timestamp", "url", unique=True),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    actor: Mapped[str] = mapped_column(String(255), nullable=False)
    url: Mapped[str] = mapped_column(String(2000), nullable=False)
    timestamp: Mapped[str] = mapped_column(String(14), nullable=False)
    title: Mapped[str | None] = mapped_column(String(300))
    job_id: Mapped[str | None] = mapped_column(String(26))


class Screenshot(Base):
    """A picture of a page taken by a browser when it was saved (``web.screenshot``).

    The picture itself is a ``resource`` record (``urn:view:<address>``) in the same WARC file as
    the capture; this row says where. It is not a capture and is never listed as one.
    ``final_url`` is where the browser ended up, so an address excluded later hides the picture.
    """

    __tablename__ = "screenshot"
    __table_args__ = (
        Index("uq_screenshot_urlkey_timestamp", "urlkey", "timestamp", unique=True),
        Index("ix_screenshot_storage_key", "storage_key"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    urlkey: Mapped[str] = mapped_column(Text, nullable=False)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    timestamp: Mapped[str] = mapped_column(String(14), nullable=False)
    final_url: Mapped[str] = mapped_column(Text, nullable=False)
    storage_key: Mapped[str] = mapped_column(Text, nullable=False)
    warc_offset: Mapped[int] = mapped_column(BigInteger, nullable=False)
    warc_record_length: Mapped[int] = mapped_column(BigInteger, nullable=False)
    width: Mapped[int] = mapped_column(Integer, nullable=False)
    height: Mapped[int] = mapped_column(Integer, nullable=False)
    bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)


class Watchlist(Base):
    """Crawl watchlist (CONTRACT §3, web.watchlist)."""

    __tablename__ = "watchlist"
    __table_args__ = {"schema": WEB_SCHEMA}

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    pattern: Mapped[str] = mapped_column(Text, nullable=False)  # url pattern / domain
    scope: Mapped[str | None] = mapped_column(String(32))
    politeness: Mapped[dict | None] = mapped_column(JSONB)  # rate/delay policy
    owner: Mapped[str | None] = mapped_column(String(255))
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    checkpoints: Mapped[list[BackfillCheckpoint]] = relationship(back_populates="watchlist")


class BackfillCheckpoint(Base):
    """Backfill cursor (CONTRACT §3, web.backfill_checkpoint).

    ``(watchlist_id, urlkey, timestamp, digest)`` identifies progress; run and
    lifetime cursors track resumable state.
    """

    __tablename__ = "backfill_checkpoint"
    __table_args__ = {"schema": WEB_SCHEMA}

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    watchlist_id: Mapped[str] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.watchlist.id"), nullable=False, index=True
    )
    urlkey: Mapped[str | None] = mapped_column(Text)
    timestamp: Mapped[str | None] = mapped_column(String(14))
    digest: Mapped[str | None] = mapped_column(String(32))  # sha1_b32 from upstream CDX
    run_cursor: Mapped[dict | None] = mapped_column(JSONB)  # this-run source cursor
    lifetime_cursor: Mapped[dict | None] = mapped_column(JSONB)  # all-time high-water mark
    updated_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    watchlist: Mapped[Watchlist] = relationship(back_populates="checkpoints")


class ImportJob(Base):
    """Import job + per-record checkpoint (CONTRACT §3, §2.5, web.import_job).

    ``source_cursor`` holds the per-source cursor (CDX resumeKey / WARC byte
    offset / HAR index) and ``record_state`` the per-record processing state.
    """

    __tablename__ = "import_job"
    __table_args__ = (
        _in("source", CAPTURE_SOURCE, "source"),
        _in("status", IMPORT_JOB_STATUS, "status"),
        {"schema": WEB_SCHEMA},
    )

    id: Mapped[str] = mapped_column(String(26), primary_key=True)  # ULID
    source: Mapped[str] = mapped_column(String(16), nullable=False)
    source_ref: Mapped[str | None] = mapped_column(Text)  # input file / URL / dir
    web_collection_id: Mapped[str | None] = mapped_column(
        ForeignKey(f"{WEB_SCHEMA}.collection.id")
    )
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="queued")
    source_cursor: Mapped[dict | None] = mapped_column(JSONB)  # §2.5 checkpoint
    record_state: Mapped[dict | None] = mapped_column(JSONB)  # per-record processing state
    stats: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[_dt.datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
