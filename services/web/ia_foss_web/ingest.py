"""WARC ingest → index path for the WEB engine (CONTRACT §1–§3, D14′).

Parse a ``.warc(.gz)`` with ``warcio`` and populate ``web.payload`` /
``web.storage_object`` / ``web.capture`` so the captures become queryable through
the CDX projection (CONTRACT §4) and, later, replayable.

Design notes (all tagged to the contract):

* **Four identities (§2, D14′).** A capture is the event of observing one URL at
  one instant; it *references* a payload but is never identified by it. Payload
  storage is deduplicated on the content address (``sha256``) while **every**
  capture row is retained.
* **Digest byte-domain (§1).** The payload digest covers the HTTP response
  **entity body**, transfer-decoded (de-chunked) with **content-encoding
  preserved** (gzip stays gzipped). ``warcio.content_stream()`` would *also*
  decode content-encoding, so it is deliberately **not** used here; we read the
  raw stream (de-chunking only when ``Transfer-Encoding: chunked``).
* **Three digest encodings (§1).** ``sha1_b32`` (CDX lookup), ``sha256`` + length
  (verified content address), plus whole-object ``sha256`` on the WARC segment.
* **Revisit closure (§3).** A ``revisit`` row carries ``refers_to_capture_id``
  resolved by the ``(urlkey → payload)`` closure and reuses the original
  payload's content address after verifying the advertised SHA-1 matches.
* **Idempotent re-ingest.** Keyed on ``WARC-Record-ID``: a record already present
  is skipped, so re-running does not duplicate captures.
* **CDX length (§4).** ``web.capture.warc_record_length`` stores the *compressed*
  WARC record size (``ArchiveIterator.get_record_length()``), projected as the
  CDX ``length`` field. Read order matters: the payload is read first, because
  ``get_record_offset()``/``get_record_length()`` drain the record stream.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from sqlalchemy.orm import Session
from surt import surt
from warcio.archiveiterator import ArchiveIterator
from warcio.bufferedreaders import ChunkedDataReader

from .ids import new_ulid, sha1_b32_digest, to_timestamp14
from .models import Capture, Collection, Payload, StorageObject
from .session import get_sessionmaker
from .simhash import content_simhash

CAPTURE_RECORD_TYPES = ("response", "revisit", "resource")


# Longest canonical address (in bytes) a capture may have. The same 2000 the rest of the web archive
# uses for an address (saving a page, importing, searching), and safely inside what the database's
# ordered index can hold in one entry.
MAX_URLKEY_BYTES = 2000

# How many distinct (address, content) pairs one run remembers for matching revisits. Past this a
# revisit in a huge file is left unmatched (it then serves nothing) instead of memory growing.
MAX_IN_RUN_ORIGINALS = 500_000


class TooManyRecords(ValueError):
    """The file holds more records than ``ingest_warc(max_records=...)`` allows."""

    def __init__(self, limit: int) -> None:
        super().__init__(f"more than {limit} records")
        self.limit = limit


@dataclass
class IngestStats:
    warc: str
    collection: str
    captures_written: int = 0
    captures_skipped: int = 0  # idempotent re-ingest (record-id already present)
    payloads_written: int = 0  # new web.payload rows created this run
    revisits_resolved: int = 0
    revisits_dangling: int = 0
    addresses_too_long: int = 0  # records left out: address beyond MAX_URLKEY_BYTES
    bad_dates: int = 0  # records left out (uploaded files): no valid WARC-Date
    not_web: int = 0  # records left out (uploaded files): not an http(s) address
    discrepancies: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "warc": self.warc,
            "collection": self.collection,
            "captures_written": self.captures_written,
            "captures_skipped": self.captures_skipped,
            "payloads_written": self.payloads_written,
            "revisits_resolved": self.revisits_resolved,
            "revisits_dangling": self.revisits_dangling,
            "addresses_too_long": self.addresses_too_long,
            "bad_dates": self.bad_dates,
            "not_web": self.not_web,
            "discrepancies": self.discrepancies,
        }


# --- low-level record helpers --------------------------------------------------

# The entity body is STREAMED (never fully materialised) at ingest: identity digests are computed
# incrementally and only this bounded prefix is retained, for the fuzzy content fingerprint. The
# prefix matches simhash's own cap (``_MAX_TEXT_BYTES``), so passing it is equivalent to passing the
# whole body — content_simhash would truncate to the same bytes anyway.
_FINGERPRINT_PREFIX_BYTES = 2_000_000

# Read the stream in 1 MiB chunks so a gigabyte record never sits in memory all at once.
_ENTITY_CHUNK_BYTES = 1 << 20


@dataclass
class _EntityDigest:
    """One streaming pass over an entity body: its identity digests, exact byte length, and a bounded
    leading prefix (for the fuzzy fingerprint only). The full body is never held in memory."""

    sha1_b32: str
    sha256_hex: str
    length: int
    prefix: bytes


def _entity_stream(rec):
    """The transfer-decoded, content-encoding-PRESERVED entity byte stream (CONTRACT §1). Never calls
    ``content_stream()`` (it also strips content-encoding); yields the raw stream, de-chunked only for
    ``Transfer-Encoding: chunked``. Both returned objects expose ``.read(n)``."""
    te = ""
    if rec.http_headers is not None:
        te = (rec.http_headers.get_header("Transfer-Encoding") or "").lower()
    if te == "chunked":
        # decomp_type=None → de-chunk WITHOUT decompressing content-encoding.
        return ChunkedDataReader(rec.raw_stream, decomp_type=None)
    return rec.raw_stream


def _read_entity_body(rec) -> bytes:
    """The FULL entity body as bytes. Used by raw ``id_`` replay, which must serve the exact archived
    bytes. Ingest does NOT use this — it streams via ``_digest_entity_body`` so a huge record is never
    fully materialised just to compute its digests (replay's own size bounds live in ``replay.py``)."""
    return _entity_stream(rec).read()


def _digest_entity_body(rec) -> _EntityDigest:
    """Stream the entity body ONCE: incremental SHA-1 + SHA-256 + exact byte count, keeping only the
    first ``_FINGERPRINT_PREFIX_BYTES`` for the fuzzy fingerprint — the full body is never held in
    memory just to compute its digests (the old path read the whole thing). This bounds
    the common ``Content-Length`` case to ``_ENTITY_CHUNK_BYTES`` at a time.

    RESIDUAL (tracked follow-up): for ``Transfer-Encoding: chunked``, warcio's ``ChunkedDataReader``
    buffers each DECLARED chunk whole before our ``read(n)`` sees it, so a single chunk declaring a
    huge size still allocates that much (the previous whole-body reader did too). Fully bounding that
    needs a streaming dechunker that caps per-chunk reads. It is operator-ingest-input-scoped (the
    operator chooses which WARCs to ingest), not reachable via a public request."""
    stream = _entity_stream(rec)
    sha1 = hashlib.sha1()
    sha256 = hashlib.sha256()
    length = 0
    prefix = bytearray()
    for chunk in iter(lambda: stream.read(_ENTITY_CHUNK_BYTES), b""):
        sha1.update(chunk)
        sha256.update(chunk)
        length += len(chunk)
        if len(prefix) < _FINGERPRINT_PREFIX_BYTES:
            prefix += chunk[: _FINGERPRINT_PREFIX_BYTES - len(prefix)]
    return _EntityDigest(
        sha1_b32=sha1_b32_digest(sha1.digest()),
        sha256_hex=sha256.hexdigest(),
        length=length,
        prefix=bytes(prefix),
    )


def _mime_from_http(rec) -> str | None:
    hdrs = rec.http_headers
    ctype = (
        hdrs.get_header("Content-Type")
        if hdrs is not None
        else rec.rec_headers.get_header("Content-Type")
    )
    if not ctype:
        return None
    return ctype.split(";", 1)[0].strip() or None


def _content_encoding_from_http(rec) -> str | None:
    """The archived ``Content-Encoding`` header (e.g. ``gzip``), or None. Passed to the FUZZY
    fingerprint so a gzip/deflate-stored page is simhashed on its real markup, not the compressed
    bytes. The stored entity keeps its content-encoding (CONTRACT §1); this is read-only metadata for
    the best-effort text path and never affects payload identity."""
    hdrs = rec.http_headers
    if hdrs is None:
        return None
    enc = hdrs.get_header("Content-Encoding")
    return enc.strip() if enc and enc.strip() else None


def _status_from_http(rec) -> int | None:
    if rec.http_headers is None:
        return None
    code = rec.http_headers.get_statuscode()
    if not code or not code.strip():
        return None
    try:
        return int(code.strip())
    except ValueError:
        return None


def _headers_digest(rec) -> str | None:
    if rec.http_headers is None:
        return None
    try:
        raw = rec.http_headers.to_bytes()
    except Exception:
        return None
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def _advertised_sha1_b32(rec) -> str | None:
    adv = rec.rec_headers.get_header("WARC-Payload-Digest")
    if adv and adv.lower().startswith("sha1:"):
        return adv.split(":", 1)[1]
    return None


def _whole_object(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


# --- upserts -------------------------------------------------------------------

def _get_or_create_collection(session: Session, slug: str, visibility: str) -> Collection:
    coll = session.query(Collection).filter_by(slug=slug).one_or_none()
    if coll is None:
        coll = Collection(id=new_ulid(), slug=slug, visibility=visibility)
        session.add(coll)
        session.flush()
    return coll


def _get_or_create_storage_object(session: Session, path: Path) -> StorageObject:
    storage_key = path.name
    obj = session.query(StorageObject).filter_by(storage_key=storage_key).one_or_none()
    if obj is not None:
        return obj
    object_sha256, size = _whole_object(path)
    # An imported, already-complete WARC is an immutable, sealed-and-published
    # segment (CONTRACT §3 / §8.4 — only `published` objects may be referenced).
    obj = StorageObject(
        id=new_ulid(),
        storage_key=storage_key,
        object_sha256=object_sha256,
        size=size,
        status="published",
        sealed_at=_dt.datetime.now(_dt.UTC),
    )
    session.add(obj)
    session.flush()
    return obj


# --- revisit resolution --------------------------------------------------------

# The visibilities an original may have for a record of a given visibility to borrow its body.
_AS_VISIBLE_AS = {
    "public": ("public",),
    "unlisted": ("public", "unlisted"),
    "private": ("public", "unlisted", "private"),
}


def _resolve_revisit(
    session: Session,
    urlkey: str,
    advertised_b32: str | None,
    in_run: dict[tuple[str, str], tuple[str, str | None]],
    visibility: str = "public",
) -> tuple[str, str | None] | None:
    """Resolve a revisit to its original via the (urlkey → payload) closure.

    Returns ``(refers_to_capture_id, payload_sha256)`` or ``None`` if dangling.
    The advertised SHA-1 must match the original payload (CONTRACT §2: verify
    before reusing a stored payload). Only an original that is in the archive and at least as
    visible as this record is taken: a revisit must never borrow the body of a page that is
    private or not published (replay checks again, since that can change later).
    """
    if advertised_b32 is None:
        return None
    hit = in_run.get((urlkey, advertised_b32))
    if hit is not None:
        return hit
    row = (
        session.query(Capture.capture_id, Capture.payload_sha256)
        .join(Payload, Capture.payload_sha256 == Payload.sha256)
        .filter(
            Capture.urlkey == urlkey,
            Payload.sha1_b32 == advertised_b32,
            Capture.record_type != "revisit",
            Capture.published.is_(True),
            Capture.visibility.in_(_AS_VISIBLE_AS.get(visibility, ("public",))),
        )
        .order_by(Capture.timestamp.asc())
        .first()
    )
    if row is not None:
        return row[0], row[1]
    return None


# --- main ingest ---------------------------------------------------------------

def ingest_warc(
    session: Session,
    warc_path: str | Path,
    *,
    collection_slug: str = "default",
    visibility: str = "public",
    source: str = "import_warc",
    skip_prefixes: tuple[str, ...] = (),
    source_id: str | None = None,
    source_ref: str | None = None,
    storage: StorageObject | None = None,
    published: bool = True,
    commit_every: int = 0,
    fence: Callable[[], None] | None = None,
    max_records: int = 0,
) -> IngestStats:
    """Ingest one WARC file into ``web.*`` (idempotent on ``WARC-Record-ID``).

    ``skip_prefixes``: records whose target starts with one of these are not captures and are
    left out of the index (Save Page Now keeps a page's screenshot in the file as ``urn:view:``).

    ``source_id``: the file came from an item (sources.py). Its captures belong to that source
    alone: they are written hidden (``published=False``, shown later as one step), a record ID is
    only checked against the same source (one person's file can neither hide nor be hidden by
    another's), a revisit is only matched to a record earlier in the same file, and a record
    with no usable date or a non-web address is counted and left out instead of failing the
    file. ``commit_every`` commits in batches, calling ``fence`` first (it raises when the work
    is no longer wanted, so nothing more is written). ``max_records`` (0 = no limit) stops with
    ``TooManyRecords`` once the file has more records than that, of any type.
    """
    path = Path(warc_path)
    stats = IngestStats(warc=str(path), collection=collection_slug)
    uploaded = source_id is not None

    coll = _get_or_create_collection(session, collection_slug, visibility)
    if storage is None:
        storage = _get_or_create_storage_object(session, path)

    if uploaded:
        existing_ids: set[str] = set()  # the source's earlier rows are removed before a run
    else:
        # Captures from uploaded files are theirs alone: they never make an import skip a record.
        existing_ids = {
            rid
            for (rid,) in session.query(Capture.warc_record_id)
            .filter(Capture.source_id.is_(None))
            .all()
            if rid
        }
    since_commit = 0
    # (urlkey, sha1_b32) -> (capture_id, payload_sha256) for revisit closure this run.
    in_run_originals: dict[tuple[str, str], tuple[str, str | None]] = {}

    with open(path, "rb") as fh:
        it = ArchiveIterator(fh)
        records = 0
        for rec in it:
            records += 1
            if max_records and records > max_records:
                raise TooManyRecords(max_records)
            rtype = rec.rec_type
            if rtype not in CAPTURE_RECORD_TYPES:
                continue
            target_uri = rec.rec_headers.get_header("WARC-Target-URI")
            if not target_uri:
                continue
            if skip_prefixes and target_uri.startswith(skip_prefixes):
                continue
            if uploaded and not target_uri.lower().startswith(("http://", "https://")):
                stats.not_web += 1
                continue

            try:
                urlkey = surt(target_uri)  # CONTRACT §1: Python-only SURT canon.
            except Exception:  # noqa: BLE001 — an address surt cannot read
                if not uploaded:
                    raise
                stats.not_web += 1
                continue
            # The lookup index has a size limit per entry. An address this long is skipped (and
            # counted) instead of making every other record in the file fail with it.
            if len(urlkey.encode("utf-8")) > MAX_URLKEY_BYTES:
                stats.addresses_too_long += 1
                continue
            try:
                ts14, orig_dt = to_timestamp14(rec.rec_headers.get_header("WARC-Date"))
            except (ValueError, TypeError):
                if not uploaded:
                    raise
                stats.bad_dates += 1
                continue
            record_id = rec.rec_headers.get_header("WARC-Record-ID")
            advertised_b32 = _advertised_sha1_b32(rec)

            # Read the payload BEFORE offset/length (those drain the stream).
            body_b32: str | None = None
            payload_sha256: str | None = None
            if rtype in ("response", "resource"):
                entity = _digest_entity_body(rec)
                body_b32 = entity.sha1_b32
                s256 = entity.sha256_hex
                mime = _mime_from_http(rec)
                existing_payload = session.get(Payload, s256)
                if existing_payload is None:
                    session.add(
                        Payload(
                            sha256=s256,
                            sha1_b32=body_b32,
                            length=entity.length,
                            sniffed_mime=mime,
                            # Fingerprint distinct content once (payloads dedup) for the Changes grid.
                            # Only the bounded prefix is needed — simhash caps at the same size.
                            content_simhash=content_simhash(
                                entity.prefix, mime, _content_encoding_from_http(rec)
                            ),
                        )
                    )
                    session.flush()
                    stats.payloads_written += 1
                payload_sha256 = s256
                if advertised_b32 and advertised_b32 != body_b32:
                    stats.discrepancies.append(
                        f"{target_uri}@{ts14}: advertised {advertised_b32} "
                        f"!= computed {body_b32}"
                    )

            offset = it.get_record_offset()
            rec_len = it.get_record_length()

            if record_id and record_id in existing_ids:
                stats.captures_skipped += 1
                continue

            capture_id = new_ulid()
            status: int | None = None
            mime = None
            redirect_target = None
            refers_to_capture_id = None

            if rtype in ("response", "resource"):
                status = _status_from_http(rec)
                mime = _mime_from_http(rec)
                if status is not None and 300 <= status < 400 and rec.http_headers:
                    redirect_target = rec.http_headers.get_header("Location")
                if body_b32 is not None and len(in_run_originals) < MAX_IN_RUN_ORIGINALS:
                    in_run_originals[(urlkey, body_b32)] = (capture_id, payload_sha256)
            else:  # revisit: status stays NULL (CONTRACT §4 → "-")
                if uploaded:
                    # Only what this very file holds: a hand-made file must not claim it repeats
                    # a page from somewhere else in the archive.
                    resolved = (
                        in_run_originals.get((urlkey, advertised_b32)) if advertised_b32 else None
                    )
                else:
                    resolved = _resolve_revisit(
                        session, urlkey, advertised_b32, in_run_originals, visibility
                    )
                if resolved is not None:
                    refers_to_capture_id, payload_sha256 = resolved
                    stats.revisits_resolved += 1
                else:
                    stats.revisits_dangling += 1

            session.add(
                Capture(
                    capture_id=capture_id,
                    urlkey=urlkey,
                    original_url=target_uri,
                    timestamp=ts14,
                    orig_datetime=orig_dt,
                    http_method="GET",
                    status=status,
                    mime=mime,
                    redirect_target=redirect_target,
                    record_type=rtype,
                    payload_sha256=payload_sha256,
                    response_headers_digest=_headers_digest(rec),
                    warc_segment_id=storage.id,
                    warc_offset=offset,
                    warc_record_length=rec_len,
                    warc_record_id=record_id,
                    refers_to_capture_id=refers_to_capture_id,
                    source=source,
                    source_record_ref=source_ref or str(path),
                    source_id=source_id,
                    web_collection_id=coll.id,
                    visibility=visibility,
                    published=published,
                )
            )
            session.flush()
            stats.captures_written += 1
            if record_id:
                existing_ids.add(record_id)
            since_commit += 1
            if commit_every and since_commit >= commit_every:
                if fence is not None:
                    fence()
                session.commit()
                since_commit = 0

    if fence is not None:
        fence()
    session.commit()
    return stats


class AlreadyStored(Exception):
    """A different file with this name is already part of the archive."""


def ingest_stored(
    session: Session, warc_path: str | Path, *, remove_local: bool = False, **kw
) -> IngestStats:
    """Store a finished WARC, then index it — the ONE way a WARC becomes part of the archive.

    Stored first, indexed second, so the index never points at bytes that are not kept. A stored
    file is never overwritten: a name that is already taken is accepted only when it is the very
    same file (a repeated import), and then nothing is uploaded and nothing is ever deleted.
    ``remove_local``: the caller made ``warc_path`` for this call and wants it gone when the bytes
    live elsewhere (S3) or when the call fails.
    """
    from .warcstore import WarcStoreError, store_from_settings

    path = Path(warc_path)
    store = store_from_settings()
    remote = store is not None and not store.keeps_local
    uploaded = False
    try:
        sha256, _size = _whole_object(path)
        row = session.query(StorageObject).filter_by(storage_key=path.name).one_or_none()
        if row is not None and row.object_sha256 != sha256:
            raise AlreadyStored(f"a different file named {path.name} is already in this archive")
        if remote:
            assert store is not None
            if store.exists(path.name):
                if row is None:
                    raise AlreadyStored(f"a file named {path.name} is already in the store")
            else:
                store.put_file(path)
                uploaded = True
        try:
            stats = ingest_warc(session, path, **kw)
        except Exception:
            session.rollback()
            if uploaded:
                try:
                    store.delete(path.name)  # ours: nothing else can reference it yet
                except WarcStoreError:
                    pass
            raise
    except Exception:
        if remove_local:
            path.unlink(missing_ok=True)
        raise
    if remote and remove_local:
        path.unlink(missing_ok=True)  # the bucket holds it now
    return stats



def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m ia_foss_web.ingest",
        description="Ingest a WARC into the WEB engine index (web.capture).",
    )
    parser.add_argument("warc", help="path to a .warc or .warc.gz file")
    parser.add_argument("--collection", default="default", help="web collection slug")
    parser.add_argument(
        "--visibility", default="public", choices=["public", "unlisted", "private"]
    )
    parser.add_argument(
        "--source",
        default="import_warc",
        choices=["native", "backfill", "import_warc", "import_har", "import_dir"],
    )
    args = parser.parse_args(argv)

    with get_sessionmaker()() as session:
        stats = ingest_stored(
            session,
            args.warc,
            collection_slug=args.collection,
            visibility=args.visibility,
            source=args.source,
        )
    for k, v in stats.as_dict().items():
        print(f"{k}: {v}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
