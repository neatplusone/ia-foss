"""Identifier + digest + timestamp helpers for the WEB engine.

Small, dependency-light primitives shared by ingest and the CDX projection:

* ``new_ulid()`` — a Crockford-base32 ULID (CONTRACT §2/§3 ids are ULIDs). No
  third-party ULID package is vendored; this implementation is 48-bit
  millisecond time + 80-bit randomness, lexicographically sortable and
  monotonic within a process (so same-millisecond ids keep insertion order).
* ``sha1_b32`` / ``sha256_hex`` — the two digest encodings of CONTRACT §1.
* ``to_timestamp14`` — RFC3339/WARC-Date → 14-digit ``YYYYMMDDhhmmss`` UTC key,
  rejecting impossible dates via a round-trip check (CONTRACT §1).
"""

from __future__ import annotations

import base64
import datetime as _dt
import hashlib
import os
import threading
import time

# Crockford base32 (no I, L, O, U) — the ULID alphabet.
_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

_lock = threading.Lock()
_last_ms = 0
_last_rand = 0


def _encode(value: int, length: int) -> str:
    out = []
    for _ in range(length):
        out.append(_CROCKFORD[value & 0x1F])
        value >>= 5
    return "".join(reversed(out))


def new_ulid(now_ms: int | None = None) -> str:
    """Return a 26-char Crockford-base32 ULID, monotonic within the process."""
    global _last_ms, _last_rand
    with _lock:
        ms = int(time.time() * 1000) if now_ms is None else now_ms
        if ms <= _last_ms:
            # Same (or clock-regressed) millisecond: increment randomness so the
            # id still sorts after the previous one.
            ms = _last_ms
            rand = _last_rand + 1
        else:
            rand = int.from_bytes(os.urandom(10), "big")
        _last_ms = ms
        _last_rand = rand
    return _encode(ms, 10) + _encode(rand & ((1 << 80) - 1), 16)


def sha1_b32_digest(raw_digest: bytes) -> str:
    """Bare base32 of an ALREADY-COMPUTED raw SHA-1 digest — the streaming variant of ``sha1_b32``,
    so a body can be hashed incrementally (``hashlib.sha1(); …update(chunk)…; .digest()``) without
    ever being fully materialised. Identical output to ``sha1_b32`` for the same bytes."""
    return base64.b32encode(raw_digest).decode("ascii")


def sha1_b32(data: bytes) -> str:
    """Bare base32 SHA-1 (CONTRACT §1 — CDX ``digest`` form, no ``sha1:`` prefix)."""
    return sha1_b32_digest(hashlib.sha1(data).digest())


def sha256_hex(data: bytes) -> str:
    """Hex SHA-256 (CONTRACT §1 — internal content address)."""
    return hashlib.sha256(data).hexdigest()


def to_timestamp14(warc_date: str) -> tuple[str, _dt.datetime]:
    """Parse a WARC-Date / RFC3339 instant into (14-digit UTC key, aware datetime).

    Rejects impossible dates (CONTRACT §1): the parse itself rejects e.g. month 13,
    and the 14-digit key round-trips back to the same calendar instant.
    """
    s = warc_date.strip()
    # Normalise a trailing Z to +00:00 for fromisoformat; keep sub-second precision.
    iso = s[:-1] + "+00:00" if s.endswith("Z") else s
    dt = _dt.datetime.fromisoformat(iso)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=_dt.UTC)
    dt_utc = dt.astimezone(_dt.UTC)
    ts14 = dt_utc.strftime("%Y%m%d%H%M%S")
    # Round-trip guard: the key must parse back to the same whole-second instant.
    back = _dt.datetime.strptime(ts14, "%Y%m%d%H%M%S").replace(tzinfo=_dt.UTC)
    if back != dt_utc.replace(microsecond=0):
        raise ValueError(f"impossible/non-round-tripping WARC date: {warc_date!r}")
    return ts14, dt_utc
