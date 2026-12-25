"""Fixity verification — at-rest tamper-evidence for stored captures (CONTRACT §2, §8).

Recompute a stored capture's payload digest from the WARC bytes on disk (read through a
:class:`~ia_foss_web.warcstore.WarcStore`) and compare it to the digest recorded at ingest. A
mismatch means the stored bytes changed since import — corruption, bit-rot, or tampering at rest.

**Same digest convention as replay.** This reuses the *exact* convention
:func:`ia_foss_web.replay.read_identity` enforces inline when it serves a capture: the entity body
per CONTRACT §1 (``_read_entity_body`` — transfer-decoded, content-encoding preserved, gzip stays
gzipped) hashed with :func:`ia_foss_web.ids.sha1_b32` (the CDX / ``WARC-Payload-Digest`` lookup
identity) and :func:`~ia_foss_web.ids.sha256_hex` (the verified content address, D14′). No new
digest is invented here. Replay verifies one capture at the moment it is served and *raises* on a
mismatch; fixity verifies a batch out-of-band and *reports* every result without raising, so an
operator (or a scheduled job) can sweep the whole archive and get an inventory of what drifted.

**What this does and does NOT prove (be honest — see docs/design/integrity-tamper-evidence.md).**
A digest match proves the stored bytes are identical to the bytes recorded at import time. It does
**not** authenticate the *source*: if archive.org (or an upstream mirror) served altered bytes, or a
man-in-the-middle altered them in transit, the recorded digest simply pins whatever arrived, and a
later re-check will happily pass. Detecting source/transit tampering needs a signature over an
independently-trusted digest (Ed25519-signed manifest — designed in the doc, not built here because
the ``cryptography`` dependency is not installed). Fixity answers exactly one question: *have the
bytes changed since we stored them?*
"""

from __future__ import annotations

import argparse
import io
import sys
import zlib
from dataclasses import dataclass, field

from sqlalchemy.orm import Session
from warcio.archiveiterator import ArchiveIterator
from warcio.exceptions import ArchiveLoadFailed

from .ids import sha1_b32, sha256_hex
from .ingest import _read_entity_body
from .models import Capture, Payload
from .warcstore import WarcStore, WarcStoreError

# Exceptions raised by warcio / zlib / gzip when a stored WARC member is corrupt,
# truncated, or otherwise unparseable — distinct from a WarcStoreError (which means the
# exact-length byte range itself could not be read). Observed on real corruption:
# ``ArchiveLoadFailed`` on bad gzip magic or malformed record framing; ``zlib.error`` /
# ``OSError`` (``gzip.BadGzipFile`` is a subclass) on bad compressed bytes; ``EOFError`` on
# truncation; and a bare ``AttributeError`` from warcio internals on a malformed header.
# The fixity sweep exists to *report* exactly these, so they are turned into an UNREADABLE
# result per record instead of being allowed to abort the whole batch.
_CORRUPT_RECORD_ERRORS = (ArchiveLoadFailed, zlib.error, OSError, EOFError, ValueError, AttributeError)

# Result states for a single capture's fixity check.
OK = "ok"  # recomputed digest matches the recorded digest
MISMATCH = "mismatch"  # recomputed digest DIFFERS — tamper / corruption at rest
UNREADABLE = "unreadable"  # stored bytes could not be read / no record in range
SKIPPED = "skipped"  # nothing to verify against (no recorded digest / dangling revisit)


@dataclass
class FixityResult:
    """Outcome of verifying one capture (or one stored record)."""

    capture_id: str | None
    status: str
    detail: str = ""
    expected_sha1_b32: str | None = None
    actual_sha1_b32: str | None = None
    expected_sha256: str | None = None
    actual_sha256: str | None = None

    @property
    def ok(self) -> bool:
        return self.status == OK


@dataclass
class FixitySummary:
    """Aggregate of a batch fixity run."""

    results: list[FixityResult] = field(default_factory=list)

    @property
    def total(self) -> int:
        return len(self.results)

    def _count(self, status: str) -> int:
        return sum(1 for r in self.results if r.status == status)

    @property
    def ok(self) -> int:
        return self._count(OK)

    @property
    def mismatched(self) -> int:
        return self._count(MISMATCH)

    @property
    def unreadable(self) -> int:
        return self._count(UNREADABLE)

    @property
    def skipped(self) -> int:
        return self._count(SKIPPED)

    @property
    def failures(self) -> list[FixityResult]:
        """Results that are evidence of a problem (tamper/corruption or an unreadable store)."""
        return [r for r in self.results if r.status in (MISMATCH, UNREADABLE)]

    @property
    def clean(self) -> bool:
        """True when nothing mismatched and nothing was unreadable."""
        return not self.failures

    def as_dict(self) -> dict:
        return {
            "total": self.total,
            "ok": self.ok,
            "mismatched": self.mismatched,
            "unreadable": self.unreadable,
            "skipped": self.skipped,
            "clean": self.clean,
        }


# --- core (pure; no DB) --------------------------------------------------------

def _body_from_store(store: WarcStore, storage_key: str, offset: int, length: int) -> bytes | None:
    """Entity body of the first record in a stored WARC range (mirror of ``replay._read_body``).

    Reuses ``ingest._read_entity_body`` so the hashed byte-domain is identical to what ingest
    hashed and what replay serves (CONTRACT §1).
    """
    raw = store.read_record(storage_key, offset, length)
    for rec in ArchiveIterator(io.BytesIO(raw)):
        return _read_entity_body(rec)
    return None


def verify_record(
    store: WarcStore,
    storage_key: str,
    offset: int,
    length: int,
    *,
    capture_id: str | None = None,
    expected_sha1_b32: str | None = None,
    expected_sha256: str | None = None,
) -> FixityResult:
    """Recompute the payload digest of one stored WARC record and compare to the expected digest.

    Pure: reads only through ``store`` and needs no database. Returns a :class:`FixityResult`
    rather than raising, so a batch can collect every outcome. When neither expected digest is
    given, the record is ``SKIPPED`` (nothing to verify against).
    """
    try:
        body = _body_from_store(store, storage_key, offset, length)
    except WarcStoreError as exc:
        return FixityResult(capture_id, UNREADABLE, f"store read failed: {exc}")
    except _CORRUPT_RECORD_ERRORS as exc:
        # The bytes were read, but the WARC member could not be decompressed/parsed — corruption
        # or bit-rot in the record framing itself. Report it and let the sweep continue.
        return FixityResult(
            capture_id, UNREADABLE, f"unreadable WARC record: {type(exc).__name__}: {exc}"
        )
    if body is None:
        return FixityResult(capture_id, UNREADABLE, "no WARC record in the stored range")

    actual_sha1 = sha1_b32(body)
    actual_sha256 = sha256_hex(body)

    if expected_sha1_b32 is None and expected_sha256 is None:
        return FixityResult(
            capture_id, SKIPPED, "no recorded digest to verify against",
            actual_sha1_b32=actual_sha1, actual_sha256=actual_sha256,
        )

    mismatches: list[str] = []
    if expected_sha1_b32 is not None and actual_sha1 != expected_sha1_b32:
        mismatches.append(f"sha1_b32 recorded {expected_sha1_b32} != computed {actual_sha1}")
    if expected_sha256 is not None and actual_sha256 != expected_sha256:
        mismatches.append(f"sha256 recorded {expected_sha256} != computed {actual_sha256}")

    return FixityResult(
        capture_id,
        OK if not mismatches else MISMATCH,
        "; ".join(mismatches),
        expected_sha1_b32=expected_sha1_b32,
        actual_sha1_b32=actual_sha1,
        expected_sha256=expected_sha256,
        actual_sha256=actual_sha256,
    )


# --- capture / batch (DB-aware) ------------------------------------------------

def verify_capture(session: Session, store: WarcStore, capture: Capture) -> FixityResult:
    """Verify one capture's stored payload against the recorded :class:`Payload` digest.

    The expected digest is the shared ``web.payload`` row (``sha1_b32`` + content-address
    ``sha256``). The body source follows replay's rule: a ``revisit`` row holds no bytes of its
    own, so verification follows ``refers_to_capture_id`` to the payload-bearing original (the same
    closure replay resolves). A capture with no recorded payload (e.g. a pure redirect we did not
    digest) or a dangling revisit is ``SKIPPED``.
    """
    expected_sha1 = expected_sha256 = None
    if capture.payload_sha256:
        payload = session.get(Payload, capture.payload_sha256)
        if payload is not None:
            expected_sha1 = payload.sha1_b32
            expected_sha256 = payload.sha256

    body_src: Capture = capture
    if capture.record_type == "revisit":
        if not capture.refers_to_capture_id:
            return FixityResult(capture.capture_id, SKIPPED, "dangling revisit (no original)")
        original = session.get(Capture, capture.refers_to_capture_id)
        if original is None:
            return FixityResult(capture.capture_id, UNREADABLE, "revisit original row missing")
        body_src = original

    seg = body_src.warc_segment
    if seg is None or body_src.warc_offset is None or body_src.warc_record_length is None:
        return FixityResult(capture.capture_id, SKIPPED, "capture has no stored WARC location")

    return verify_record(
        store,
        seg.storage_key,
        body_src.warc_offset,
        body_src.warc_record_length,
        capture_id=capture.capture_id,
        expected_sha1_b32=expected_sha1,
        expected_sha256=expected_sha256,
    )


def verify_all(
    session: Session,
    store: WarcStore,
    *,
    captures: list[Capture] | None = None,
    collection_slug: str | None = None,
    include_revisits: bool = False,
) -> FixitySummary:
    """Verify a batch of captures and return a :class:`FixitySummary`.

    With no ``captures`` given, queries ``web.capture`` (optionally scoped to one collection by
    slug). By default ``revisit`` rows are skipped — their bytes live on the original they point
    at, which is verified directly — unless ``include_revisits`` is set (then each revisit is
    verified through its original too).
    """
    if captures is None:
        q = session.query(Capture)
        if collection_slug is not None:
            from .models import Collection

            q = q.join(Collection, Capture.web_collection_id == Collection.id).filter(
                Collection.slug == collection_slug
            )
        captures = q.order_by(Capture.timestamp.asc(), Capture.capture_id.asc()).all()

    summary = FixitySummary()
    for cap in captures:
        if cap.record_type == "revisit" and not include_revisits:
            continue
        summary.results.append(verify_capture(session, store, cap))
    return summary


# --- CLI -----------------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    """Thin CLI: sweep stored captures and report fixity (exit 1 if anything failed).

    Reads the WarcStore root from ``IA_FOSS_WEB_WARC_STORE_DIR`` (settings) and the DB from the
    usual engine config, so it runs in the same environment as the service.
    """
    parser = argparse.ArgumentParser(
        prog="python -m ia_foss_web.fixity",
        description="Verify at-rest fixity of stored captures (recompute vs recorded digest).",
    )
    parser.add_argument("--collection", default=None, help="limit to one web collection slug")
    parser.add_argument(
        "--include-revisits", action="store_true", help="also verify revisit rows via their original"
    )
    parser.add_argument(
        "--warc-store-dir", default=None, help="override the WarcStore root (else settings)"
    )
    args = parser.parse_args(argv)

    from .session import get_sessionmaker
    from .warcstore import LocalFsWarcStore, store_from_settings

    # An explicit directory wins; otherwise check wherever this archive keeps its files.
    store = LocalFsWarcStore(args.warc_store_dir) if args.warc_store_dir else store_from_settings()
    if store is None:
        print("error: no WarcStore configured (set IA_FOSS_WEB_WARC_STORE_DIR or --warc-store-dir)")
        return 2

    with get_sessionmaker()() as session:
        summary = verify_all(
            session,
            store,
            collection_slug=args.collection,
            include_revisits=args.include_revisits,
        )

    for k, v in summary.as_dict().items():
        print(f"{k}: {v}")
    for r in summary.failures:
        print(f"FAIL [{r.status}] capture={r.capture_id}: {r.detail}")
    return 0 if summary.clean else 1


if __name__ == "__main__":
    sys.exit(main())
