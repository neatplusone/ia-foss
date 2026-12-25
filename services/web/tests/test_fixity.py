"""Fixity (at-rest tamper-evidence) tests for ``ia_foss_web.fixity``.

The core slice is a *pure* recompute-and-compare over stored WARC bytes, so these tests build tiny
synthetic WARCs in ``tmp_path`` (the pattern used by ``test_replay.test_resource_record...``) and
run **without a database** — they are green regardless of whether a ``*_test`` Postgres is
configured. One end-to-end test does a real ingest and is DB-gated (skips without a ``*_test`` DB,
like the rest of the DB-backed suite; see ``conftest``).

What is proven:
* a stored record whose bytes are intact verifies OK (gzipped and uncompressed);
* mutating the stored bytes on disk → MISMATCH (the tamper-evidence we want);
* feeding a wrong recorded digest → MISMATCH;
* an unreadable/short range → UNREADABLE (not a crash);
* no recorded digest → SKIPPED;
* ``verify_capture`` resolves a revisit to its original and reports per-capture results;
* ``verify_all`` aggregates a batch and flags the tampered one.
"""

from __future__ import annotations

import io
from pathlib import Path
from types import SimpleNamespace

import pytest
from warcio.archiveiterator import ArchiveIterator
from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

from ia_foss_web.config import settings
from ia_foss_web.fixity import (
    MISMATCH,
    OK,
    SKIPPED,
    UNREADABLE,
    FixitySummary,
    verify_all,
    verify_capture,
    verify_record,
)
from ia_foss_web.ids import sha1_b32, sha256_hex
from ia_foss_web.ingest import (
    _FINGERPRINT_PREFIX_BYTES,
    _digest_entity_body,
    _read_entity_body,
)
from ia_foss_web.warcstore import LocalFsWarcStore

# --- helpers ------------------------------------------------------------------

def _write_response(writer: WARCWriter, uri: str, body: bytes, ctype: str = "text/html") -> None:
    headers = StatusAndHeaders(
        "200 OK",
        [("Content-Type", ctype), ("Content-Length", str(len(body)))],
        protocol="HTTP/1.1",
    )
    writer.write_record(
        writer.create_warc_record(uri, "response", payload=io.BytesIO(body), http_headers=headers)
    )


def _build_warc(path: Path, records: list[tuple[str, bytes]], *, gzip: bool) -> list[dict]:
    """Write a WARC and return, per record, its ``storage_key``/offset/length + expected digests.

    Offsets/lengths are read back with ``ArchiveIterator`` exactly as ingest records them
    (payload read BEFORE ``get_record_offset``/``get_record_length``).
    """
    with path.open("wb") as fh:
        writer = WARCWriter(fh, gzip=gzip)
        for uri, body in records:
            _write_response(writer, uri, body)

    out: list[dict] = []
    with path.open("rb") as fh:
        it = ArchiveIterator(fh)
        for rec in it:
            uri = rec.rec_headers.get_header("WARC-Target-URI")
            body = _read_entity_body(rec)
            out.append(
                {
                    "uri": uri,
                    "storage_key": path.name,
                    "offset": it.get_record_offset(),
                    "length": it.get_record_length(),
                    "sha1_b32": sha1_b32(body),
                    "sha256": sha256_hex(body),
                    "body": body,
                }
            )
    return out


RECORDS = [
    ("https://example-archive.test/", b"<!doctype html><title>home</title>UNIQUEMARKER_A"),
    ("https://example-archive.test/page2.html", b"<!doctype html><title>page2</title>UNIQUEMARKER_B"),
]


# --- streaming digest: identity digests match the whole body, prefix is bounded -------------

@pytest.mark.parametrize("gzip", [True, False])
@pytest.mark.parametrize(
    "body",
    [
        b"<!doctype html><title>small</title>hello world content",  # well under the prefix cap
        b"<p>pad</p>" + b"x" * (_FINGERPRINT_PREFIX_BYTES + 500_000),  # well OVER the prefix cap
    ],
    ids=["small", "over-cap"],
)
def test_digest_entity_body_matches_whole_body_and_bounds_prefix(tmp_path, gzip, body):
    warc = tmp_path / ("s.warc.gz" if gzip else "s.warc")
    with warc.open("wb") as fh:
        writer = WARCWriter(fh, gzip=gzip)
        _write_response(writer, "https://example-archive.test/big", body)

    with warc.open("rb") as fh:
        rec = next(iter(ArchiveIterator(fh)))
        entity = _digest_entity_body(rec)

    # Identity digests + length are computed incrementally but must equal hashing the whole body.
    assert entity.sha1_b32 == sha1_b32(body)
    assert entity.sha256_hex == sha256_hex(body)
    assert entity.length == len(body)
    # The retained fingerprint prefix never exceeds the cap, and is exactly the body's leading bytes.
    assert len(entity.prefix) == min(len(body), _FINGERPRINT_PREFIX_BYTES)
    assert entity.prefix == body[:_FINGERPRINT_PREFIX_BYTES]


# --- core: verify_record (pure, no DB) ----------------------------------------

@pytest.mark.parametrize("gzip", [True, False])
def test_verify_record_ok(tmp_path, gzip):
    warc = tmp_path / ("c.warc.gz" if gzip else "c.warc")
    recs = _build_warc(warc, RECORDS, gzip=gzip)
    store = LocalFsWarcStore(str(tmp_path))
    for r in recs:
        res = verify_record(
            store, r["storage_key"], r["offset"], r["length"],
            capture_id=r["uri"], expected_sha1_b32=r["sha1_b32"], expected_sha256=r["sha256"],
        )
        assert res.status == OK, res
        assert res.ok
        assert res.actual_sha1_b32 == r["sha1_b32"]
        assert res.actual_sha256 == r["sha256"]


def test_verify_record_wrong_recorded_digest_is_mismatch(tmp_path):
    warc = tmp_path / "c.warc.gz"
    recs = _build_warc(warc, RECORDS, gzip=True)
    store = LocalFsWarcStore(str(tmp_path))
    r = recs[0]
    # Feed a deliberately-wrong recorded digest: the stored bytes are fine but do not match it.
    bogus = "A" * 32
    res = verify_record(
        store, r["storage_key"], r["offset"], r["length"],
        capture_id=r["uri"], expected_sha1_b32=bogus, expected_sha256=r["sha256"],
    )
    assert res.status == MISMATCH
    assert res.actual_sha1_b32 == r["sha1_b32"]
    assert "sha1_b32" in res.detail


def test_verify_record_tampered_bytes_is_mismatch(tmp_path):
    """Mutate the stored bytes on disk (uncompressed WARC) → the recorded digest no longer matches."""
    warc = tmp_path / "c.warc"
    recs = _build_warc(warc, RECORDS, gzip=False)
    store = LocalFsWarcStore(str(tmp_path))
    r = recs[0]

    # Sanity: intact first.
    assert verify_record(
        store, r["storage_key"], r["offset"], r["length"],
        expected_sha1_b32=r["sha1_b32"], expected_sha256=r["sha256"],
    ).status == OK

    # Flip one byte INSIDE the entity body (locate the known marker) and rewrite the file.
    raw = warc.read_bytes()
    idx = raw.index(b"UNIQUEMARKER_A")
    mutated = bytearray(raw)
    mutated[idx] ^= 0x20  # 'U' -> 'u'
    warc.write_bytes(bytes(mutated))

    res = verify_record(
        store, r["storage_key"], r["offset"], r["length"],
        capture_id=r["uri"], expected_sha1_b32=r["sha1_b32"], expected_sha256=r["sha256"],
    )
    assert res.status == MISMATCH, res
    assert res.actual_sha1_b32 != r["sha1_b32"]
    assert res.actual_sha256 != r["sha256"]


def test_verify_record_unreadable_range(tmp_path):
    warc = tmp_path / "c.warc.gz"
    recs = _build_warc(warc, RECORDS, gzip=True)
    store = LocalFsWarcStore(str(tmp_path))
    r = recs[0]
    # A length that runs past EOF → short read → UNREADABLE (reported, not raised).
    res = verify_record(
        store, r["storage_key"], r["offset"], r["length"] + 10_000,
        expected_sha1_b32=r["sha1_b32"],
    )
    assert res.status == UNREADABLE

    # A missing storage key → UNREADABLE too.
    res2 = verify_record(store, "does-not-exist.warc.gz", 0, 10, expected_sha1_b32=r["sha1_b32"])
    assert res2.status == UNREADABLE


def test_verify_record_corrupt_warc_is_unreadable(tmp_path):
    """A stored byte range that reads fine but is a corrupt/unparseable WARC member must be
    reported UNREADABLE, not raised — this is the corruption case fixity exists to catch."""
    bad = tmp_path / "corrupt.warc.gz"
    # Valid gzip magic (so it is treated as a gz member) followed by garbage: warcio raises
    # ArchiveLoadFailed while parsing, which is NOT a WarcStoreError.
    bad.write_bytes(b"\x1f\x8b" + b"\x00" * 64)
    store = LocalFsWarcStore(str(tmp_path))
    res = verify_record(
        store, bad.name, 0, bad.stat().st_size,
        capture_id="cap-corrupt", expected_sha1_b32="A" * 32,
    )
    assert res.status == UNREADABLE, res
    assert res.capture_id == "cap-corrupt"
    assert "unreadable WARC record" in res.detail


def test_verify_all_continues_past_corrupt_record(tmp_path):
    """One corrupt record must not abort the sweep: the good record still verifies OK and the
    corrupt one is inventoried as UNREADABLE."""
    warc = tmp_path / "good.warc"
    recs = _build_warc(warc, RECORDS, gzip=False)
    bad = tmp_path / "bad.warc.gz"
    bad.write_bytes(b"\x1f\x8b" + b"\x00" * 64)  # corrupt gz member
    store = LocalFsWarcStore(str(tmp_path))

    good_cap = _capture("cap-good", recs[0])
    bad_cap = SimpleNamespace(
        capture_id="cap-bad",
        record_type="response",
        payload_sha256="x" * 64,
        refers_to_capture_id=None,
        warc_segment=SimpleNamespace(storage_key=bad.name),
        warc_offset=0,
        warc_record_length=bad.stat().st_size,
    )
    payloads = {
        recs[0]["sha256"]: _payload(recs[0]),
        "x" * 64: SimpleNamespace(sha256="x" * 64, sha1_b32="Z" * 32),
    }
    session = _FakeSession(payloads, {"cap-good": good_cap, "cap-bad": bad_cap})

    summary = verify_all(session, store, captures=[good_cap, bad_cap])
    assert summary.total == 2
    assert summary.ok == 1
    assert summary.unreadable == 1
    assert not summary.clean
    bad_fail = [r for r in summary.failures if r.capture_id == "cap-bad"]
    assert bad_fail and bad_fail[0].status == UNREADABLE


def test_verify_record_no_expected_is_skipped(tmp_path):
    warc = tmp_path / "c.warc.gz"
    recs = _build_warc(warc, RECORDS, gzip=True)
    store = LocalFsWarcStore(str(tmp_path))
    r = recs[0]
    res = verify_record(store, r["storage_key"], r["offset"], r["length"])
    assert res.status == SKIPPED
    assert res.actual_sha1_b32 == r["sha1_b32"]  # still computed, just nothing to compare to


# --- verify_capture / verify_all via a fake session (no real DB) --------------

class _FakeSession:
    """Minimal duck-typed ``session.get(Model, key)`` over in-memory dicts."""

    def __init__(self, payloads: dict, captures: dict) -> None:
        self._payloads = payloads
        self._captures = captures

    def get(self, model, key):
        from ia_foss_web.models import Capture, Payload

        if model is Payload:
            return self._payloads.get(key)
        if model is Capture:
            return self._captures.get(key)
        return None


def _payload(rec):
    return SimpleNamespace(sha256=rec["sha256"], sha1_b32=rec["sha1_b32"])


def _capture(cid, rec, *, record_type="response", refers_to=None, payload_sha256=None):
    return SimpleNamespace(
        capture_id=cid,
        record_type=record_type,
        payload_sha256=payload_sha256 if payload_sha256 is not None else rec["sha256"],
        refers_to_capture_id=refers_to,
        warc_segment=SimpleNamespace(storage_key=rec["storage_key"]),
        warc_offset=rec["offset"],
        warc_record_length=rec["length"],
    )


def test_verify_capture_ok_and_revisit_resolution(tmp_path):
    warc = tmp_path / "c.warc.gz"
    recs = _build_warc(warc, RECORDS, gzip=True)
    store = LocalFsWarcStore(str(tmp_path))
    r0 = recs[0]

    payloads = {r0["sha256"]: _payload(r0)}
    original = _capture("cap-original", r0)
    # A revisit holds no bytes of its own; it shares the original's payload + points at it.
    revisit = SimpleNamespace(
        capture_id="cap-revisit",
        record_type="revisit",
        payload_sha256=r0["sha256"],
        refers_to_capture_id="cap-original",
        warc_segment=None,
        warc_offset=None,
        warc_record_length=None,
    )
    captures = {"cap-original": original, "cap-revisit": revisit}
    session = _FakeSession(payloads, captures)

    assert verify_capture(session, store, original).status == OK
    # The revisit resolves to the original's stored bytes and also verifies OK.
    rev_res = verify_capture(session, store, revisit)
    assert rev_res.status == OK
    assert rev_res.capture_id == "cap-revisit"


def test_verify_capture_detects_tamper(tmp_path):
    warc = tmp_path / "c.warc"
    recs = _build_warc(warc, RECORDS, gzip=False)
    store = LocalFsWarcStore(str(tmp_path))
    r0 = recs[0]
    payloads = {r0["sha256"]: _payload(r0)}
    cap = _capture("cap-0", r0)
    session = _FakeSession(payloads, {"cap-0": cap})

    assert verify_capture(session, store, cap).status == OK

    raw = bytearray(warc.read_bytes())
    idx = raw.index(b"UNIQUEMARKER_A")
    raw[idx] ^= 0x20
    warc.write_bytes(bytes(raw))

    res = verify_capture(session, store, cap)
    assert res.status == MISMATCH


def test_verify_capture_dangling_revisit_skipped(tmp_path):
    warc = tmp_path / "c.warc.gz"
    recs = _build_warc(warc, RECORDS, gzip=True)
    store = LocalFsWarcStore(str(tmp_path))
    revisit = SimpleNamespace(
        capture_id="cap-x", record_type="revisit", payload_sha256=recs[0]["sha256"],
        refers_to_capture_id=None, warc_segment=None, warc_offset=None, warc_record_length=None,
    )
    session = _FakeSession({}, {})
    assert verify_capture(session, store, revisit).status == SKIPPED


def test_verify_all_flags_the_tampered_capture(tmp_path):
    warc = tmp_path / "c.warc"
    recs = _build_warc(warc, RECORDS, gzip=False)
    store = LocalFsWarcStore(str(tmp_path))
    payloads = {r["sha256"]: _payload(r) for r in recs}
    caps = [_capture(f"cap-{i}", r) for i, r in enumerate(recs)]
    session = _FakeSession(payloads, {c.capture_id: c for c in caps})

    clean = verify_all(session, store, captures=caps)
    assert isinstance(clean, FixitySummary)
    assert clean.total == 2 and clean.ok == 2 and clean.clean

    # Tamper with the first record's bytes.
    raw = bytearray(warc.read_bytes())
    idx = raw.index(b"UNIQUEMARKER_A")
    raw[idx] ^= 0x20
    warc.write_bytes(bytes(raw))

    dirty = verify_all(session, store, captures=caps)
    assert dirty.mismatched == 1
    assert not dirty.clean
    assert len(dirty.failures) == 1
    assert dirty.failures[0].capture_id == "cap-0"


# --- end-to-end against a real ingest (DB-gated: skips without a *_test DB) ----

_requires_test_db = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL); DB-backed test skipped",
)


@_requires_test_db
def test_fixity_end_to_end_real_ingest(_schema, session, tmp_path, monkeypatch):
    """Real ingest → verify_all passes; then corrupt the stored WARC → verify_all FAILS.

    DB-gated via the ``_schema``/``session`` conftest fixtures (skips when no ``*_test`` DB)."""
    from ia_foss_web.ingest import ingest_warc
    from ia_foss_web.models import Capture, StorageObject

    warc = tmp_path / "fixity_e2e.warc"  # uncompressed so we can corrupt a body byte cleanly
    _build_warc(warc, RECORDS, gzip=False)

    ingest_warc(session, warc, collection_slug="fixity-e2e", visibility="public")
    session.commit()
    store = LocalFsWarcStore(str(tmp_path))
    try:
        caps = (
            session.query(Capture)
            .join(StorageObject, Capture.warc_segment_id == StorageObject.id)
            .filter(StorageObject.storage_key == warc.name)
            .all()
        )
        assert caps, "ingest produced no captures"
        summary = verify_all(session, store, captures=caps)
        assert summary.clean, summary.as_dict()
        assert summary.ok == len(caps)

        raw = bytearray(warc.read_bytes())
        idx = raw.index(b"UNIQUEMARKER_A")
        raw[idx] ^= 0x20
        warc.write_bytes(bytes(raw))

        dirty = verify_all(session, store, captures=caps)
        assert dirty.mismatched >= 1
        assert not dirty.clean
    finally:
        for c in caps:
            session.delete(c)
        seg = (
            session.query(StorageObject)
            .filter(StorageObject.storage_key == warc.name)
            .one_or_none()
        )
        if seg is not None:
            session.delete(seg)
        session.commit()
