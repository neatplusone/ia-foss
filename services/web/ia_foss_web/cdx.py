"""Public CDX query + projection (CONTRACT §4).

The live index is Postgres ``web.capture`` (D16′); this module turns an
IA-shaped ``/cdx/search/cdx`` request into a query over it and projects the rows
to IA's wire shape. The internal capture row has many columns; the **public**
projection is the seven ordered fields ``urlkey timestamp original mimetype
statuscode digest length`` (``fl`` selects/reorders), with ``digest`` a bare
base32 SHA-1 and ``statuscode`` ``-`` for revisit rows.

Pipeline order is load-bearing (D16′): **authorization + exclusions are applied
BEFORE** ``filter``/``collapse``/``offset``/``limit`` — post-filtering would leak
counts and break paging. Private/unlisted captures are excluded from anonymous
CDX entirely (not merely hidden).
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, replace

from sqlalchemy import or_, tuple_
from sqlalchemy.orm import Session, aliased
from surt import surt
from warcio.timeutils import PAD_14_DOWN, PAD_14_UP, pad_timestamp

from .models import Capture, Exclusion, Payload, StorageObject

# All projectable fields (filter/collapse may reference any of these; `fl`
# selects which appear in the output).
DEFAULT_FIELDS = (
    "urlkey",
    "timestamp",
    "original",
    "mimetype",
    "statuscode",
    "digest",
    "length",
)
# `sha256` (the content's fingerprint), `source` (how the capture got here) and `size` (the bytes
# of the content, as sent) are opt-in via `fl`.
ALL_FIELDS = DEFAULT_FIELDS + ("offset", "filename", "simhash", "sha256", "source", "size")

MATCH_TYPES = ("exact", "prefix", "host", "domain")


@dataclass
class CdxQuery:
    url: str | None = None
    match_type: str | None = None
    from_ts: str | None = None
    to_ts: str | None = None
    limit: int | None = None
    offset: int = 0
    fl: tuple[str, ...] = DEFAULT_FIELDS
    filters: tuple[str, ...] = ()
    collapse: tuple[str, ...] = ()
    output: str = "text"


# --- URL / matchType canonicalization -----------------------------------------

def _host_of(url: str) -> str:
    u = url
    if "//" in u:
        u = u.split("//", 1)[1]
    u = u.split("/", 1)[0]
    u = u.split("@")[-1]
    u = u.split(":", 1)[0]
    return u.lower().strip(".")


def _host_surt(host: str) -> str:
    """Host → SURT host key via the same canonicalizer (e.g. ``test,example-archive``)."""
    key = surt("http://" + host + "/")  # -> "test,example-archive)/"
    return key.split(")", 1)[0]


def resolve_match(url: str | None, match_type: str | None) -> tuple[str, str] | None:
    """Return (match_type, url_or_host) applying wildcard shorthand.

    ``host/*`` ⇒ prefix, ``*.host`` ⇒ domain (CONTRACT §4). An explicit
    ``matchType`` wins over an inferred one; a trailing ``*`` is stripped.
    """
    if not url:
        return None
    u = url.strip()
    inferred = match_type
    if u.startswith("*."):
        inferred = inferred or "domain"
        u = u[2:]
    elif u.endswith("*"):
        inferred = inferred or "prefix"
        u = u[:-1]
    return (inferred or "exact"), u


_SCHEMELESS_HOST_PORT = re.compile(r"^[^/:@?#\s]+:\d{1,5}(?:[/?#]|$)")


def _surt_target(target: str) -> str:
    """SURT of a query URL. A scheme-less ``host:port/path`` (how old captures are often written,
    ``www.example.com:80/``) would otherwise be read as ``scheme:rest`` and match nothing."""
    if _SCHEMELESS_HOST_PORT.match(target):
        target = "http://" + target
    return surt(target)


def _match_filter(match_type: str, target: str):
    """Build the SQLAlchemy urlkey predicate for a matchType (CONTRACT §4)."""
    if match_type == "exact":
        return Capture.urlkey == _surt_target(target)
    if match_type == "prefix":
        return Capture.urlkey.startswith(_surt_target(target))
    host_surt = _host_surt(_host_of(target))
    if match_type == "host":
        return Capture.urlkey.startswith(host_surt + ")")
    if match_type == "domain":
        # the host itself OR any subdomain
        return or_(
            Capture.urlkey.startswith(host_surt + ")"),
            Capture.urlkey.startswith(host_surt + ","),
        )
    raise ValueError(f"unknown matchType {match_type!r}")


# --- projection ---------------------------------------------------------------

def _project(
    capture: Capture, sha1_b32: str | None, simhash: str | None, filename: str | None,
    size: int | None = None,
) -> dict[str, str]:
    is_revisit = capture.record_type == "revisit"
    return {
        "urlkey": capture.urlkey,
        "timestamp": capture.timestamp,
        "original": capture.original_url,
        "mimetype": "warc/revisit" if is_revisit else (capture.mime or "-"),
        "statuscode": "-" if is_revisit or capture.status is None else str(capture.status),
        "digest": sha1_b32 or "-",
        "length": "-" if capture.warc_record_length is None else str(capture.warc_record_length),
        "offset": "-" if capture.warc_offset is None else str(capture.warc_offset),
        "filename": filename or "-",
        # A revisit joins to the ORIGINAL payload, so it carries the original's content simhash.
        "simhash": simhash or "-",
        "sha256": capture.payload_sha256 or "-",
        "source": capture.source or "-",
        "size": "-" if size is None else str(size),
        # never an output field (not in ALL_FIELDS): for the feeds built on these rows
        "capture_id": capture.capture_id,
    }


# --- post-filters (applied AFTER authz/exclusions, in order) -------------------

def _apply_filters(rows: list[dict], filters: tuple[str, ...]) -> list[dict]:
    """IA ``filter=field:regex`` (``!`` negation, repeatable → AND)."""
    compiled: list[tuple[bool, str, re.Pattern]] = []
    for raw in filters:
        spec = raw
        neg = False
        if spec.startswith("!"):
            neg = True
            spec = spec[1:]
        if ":" not in spec:
            continue
        field, pattern = spec.split(":", 1)
        field = field.strip()
        if field not in ALL_FIELDS:
            continue
        compiled.append((neg, field, re.compile(pattern)))
    if not compiled:
        return rows
    out = []
    for row in rows:
        keep = True
        for neg, field, pat in compiled:
            hit = bool(pat.search(row.get(field, "")))
            if hit == neg:  # (match & negated) or (no-match & required) → drop
                keep = False
                break
        if keep:
            out.append(row)
    return out


def _apply_collapse(rows: list[dict], collapse: tuple[str, ...]) -> list[dict]:
    """IA ``collapse=field`` / ``collapse=timestamp:N`` — adjacent-row dedup."""
    for spec in collapse:
        field = spec
        nchars: int | None = None
        if ":" in spec:
            field, n = spec.split(":", 1)
            try:
                nchars = int(n)
            except ValueError:
                nchars = None
        if field not in ALL_FIELDS:
            continue
        out: list[dict] = []
        prev_key = object()
        for row in rows:
            val = row.get(field, "")
            key = val[:nchars] if nchars is not None else val
            if key != prev_key:
                out.append(row)
                prev_key = key
        rows = out
    return rows


# --- main query ---------------------------------------------------------------

def run_cdx(
    session: Session,
    q: CdxQuery,
    *,
    anonymous: bool = True,
    require_published_storage: bool = False,
    require_safe_filename: bool = False,
) -> list[dict]:
    """Execute a CDX query and return the ordered, projected, post-filtered rows.

    ``require_published_storage`` additionally restricts to captures whose WARC segment is a
    ``published`` storage object (CONTRACT §8.4) — used by the internal pywb-facing source so
    unpublished bytes are never range-read (the public ``/cdx`` projection leaves it off).

    ``require_safe_filename`` drops rows whose WARC ``filename`` is not a safe basename
    (:func:`_safe_warc_filename`) **before** collapse/offset/limit — again internal-feed only, so
    an ineligible row never consumes a pagination slot and hides a valid one. The public ``/cdx``
    projection leaves it off (its output stays byte-for-byte unchanged).
    """
    resolved = resolve_match(q.url, q.match_type)
    if resolved is None:
        return []
    match_type, target = resolved
    if match_type not in MATCH_TYPES:
        match_type = "exact"

    query = (
        session.query(
            Capture, Payload.sha1_b32, Payload.content_simhash, StorageObject.storage_key,
            Payload.length,
        )
        .outerjoin(Payload, Capture.payload_sha256 == Payload.sha256)
        .outerjoin(StorageObject, Capture.warc_segment_id == StorageObject.id)
    )

    # --- authorization + exclusions FIRST (D16′) ---
    query = query.filter(Capture.published.is_(True))
    if anonymous:
        # Private/unlisted excluded from anonymous CDX entirely (CONTRACT §4).
        query = query.filter(Capture.visibility == "public")
    if require_published_storage:
        # Internal pywb-facing source (R1, CONTRACT §8.4): never emit a row whose bytes live on
        # an open/sealed (non-published) segment — pywb would range-read unpublished bytes. The
        # outerjoin makes a NULL-segment row fail this predicate too (fail closed). Mirrors
        # replay.resolve_capture's StorageObject.status == 'published' guard.
        query = query.filter(StorageObject.status == "published")

    query = query.filter(_match_filter(match_type, target))

    if q.from_ts:
        query = query.filter(Capture.timestamp >= pad_timestamp(q.from_ts, PAD_14_DOWN))
    if q.to_ts:
        query = query.filter(Capture.timestamp <= pad_timestamp(q.to_ts, PAD_14_UP))

    for cond in _exclusion_conditions(session):
        query = query.filter(cond)

    query = query.order_by(
        Capture.urlkey.asc(), Capture.timestamp.asc(), Capture.capture_id.asc()
    )

    rows = [_project(cap, s1, sim, key, n) for (cap, s1, sim, key, n) in query.all()]

    if require_safe_filename:
        # Internal pywb-facing feed only (R1): drop rows pywb's PrefixResolver could not safely
        # resolve, BEFORE collapse/offset/limit — so an ineligible row never eats a pagination
        # slot and hides a valid next row. The public /cdx projection leaves this off.
        rows = [r for r in rows if _safe_warc_filename(r["filename"])]

    # --- then filter / collapse / offset / limit ---
    rows = _apply_filters(rows, q.filters)
    rows = _apply_collapse(rows, q.collapse)
    if q.offset:
        rows = rows[q.offset:]
    if q.limit is not None:
        if q.limit >= 0:
            rows = rows[: q.limit]
        else:
            rows = rows[q.limit:]  # negative = last |N|
    return rows


def count_public_captures(session: Session) -> int:
    """How many captures any visitor can see: published, public and not hidden by a rule. The
    same conditions as anonymous ``/cdx``, counted in the database. Shown under the Web tile."""
    from sqlalchemy import func

    query = session.query(func.count(Capture.capture_id)).filter(
        Capture.published.is_(True), Capture.visibility == "public"
    )
    for cond in _exclusion_conditions(session):
        query = query.filter(cond)
    return int(query.scalar() or 0)


def _exclusion_conditions(session: Session, of=Capture) -> list:
    """Exclusion predicates (NOT-matching) applied before limit/collapse (D16′, D27).

    ``of`` is the capture the rules are applied to: ``Capture``, or an alias of it when a query
    holds two captures at once.
    """
    conds = []
    for e in session.query(Exclusion).filter(Exclusion.lifted_at.is_(None)).all():
        # Only a "hide" rule takes captures out of view. "block" (save nothing new) and "allow"
        # (the allow list) are about what may be SAVED and leave what is stored visible.
        if (e.audit or {}).get("effect") in ("block", "allow"):
            continue
        if e.type == "surt_exact":
            conds.append(of.urlkey != e.target)
        elif e.type == "surt_prefix":
            # autoescape: a rule's text is literal — "_" and "%" in an address are not wildcards.
            conds.append(~of.urlkey.startswith(e.target, autoescape=True))
        elif e.type == "capture":
            conds.append(of.capture_id != e.target)
        elif e.type == "payload":
            # target may be a hex sha256 (content address) or a base32 sha1.
            if len(e.target) == 64:
                conds.append(
                    or_(of.payload_sha256 != e.target, of.payload_sha256.is_(None))
                )
            else:
                sub = session.query(Payload.sha256).filter(Payload.sha1_b32 == e.target)
                conds.append(
                    or_(of.payload_sha256.notin_(sub), of.payload_sha256.is_(None))
                )
    return conds


# --- formatting ---------------------------------------------------------------

def format_text(rows: list[dict], fl: tuple[str, ...]) -> str:
    lines = [" ".join(row.get(f, "-") for f in fl) for row in rows]
    return "\n".join(lines) + ("\n" if lines else "")


def format_json(rows: list[dict], fl: tuple[str, ...]) -> list:
    """IA ``output=json`` is an array-of-arrays; the first row is the header.

    Empty result → ``[]`` (no header), matching IA and the existing stub.
    """
    if not rows:
        return []
    out: list = [list(fl)]
    out.extend([row.get(f, "-") for f in fl] for row in rows)
    return out


# --- internal pywb-facing source (A-S2 / A-S3, replay-security §1) -------------

# STRICT ALLOWLIST for the WARC filename pywb may resolve into a byte range. Only a
# content-addressed / plain basename is ever emitted; everything else is dropped (never rewritten).
# A leading char must be alphanumeric, then alphanumerics, dot, underscore and hyphen only.
_SAFE_WARC_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def _safe_warc_filename(name: str | None) -> bool:
    """True if ``name`` is a plain basename safe to hand pywb's ``PrefixResolver``.

    pywb resolves bytes by concatenating a FIXED storage prefix with this filename
    (``warcserver/resource/pathresolvers.py`` ``PrefixResolver.__call__`` → ``template +
    filename``) with no traversal guard of its own, and it ``glob.glob()``s the result whenever the
    concatenated path contains a glob metacharacter (``*`` ``[`` ``]`` ``?``). A crafted/garbled
    published ``storage_key`` like ``*private.warc.gz`` could therefore glob-match a *different*
    WARC (private/unpublished bytes) and have our offset/length address that file — bypassing the
    SQL published-storage filter. So this is a STRICT ALLOWLIST — ``^[A-Za-z0-9][A-Za-z0-9._-]*$``
    — that **rejects** (never rewrites/transforms) path separators, ``..``, NUL, whitespace, a
    leading dot/dash, and every glob char (R1; models ``warcstore.py``'s guard at the boundary
    where the key leaves our trust). ``storage_key`` is set by ingest to a content-addressed
    basename, so a legitimate row always passes; a crafted/garbled one is dropped (fail closed)
    rather than range-read — or glob-matched — out of the WARC root.

    Accepted residual (R2-review, not fixed here): a valid basename could be a *symlink* in the
    WARC root pointing outside it. pywb opens the file through its own resolver, so a resolved-path
    / symlink-containment check cannot be added cheaply at this boundary — it belongs with the
    future custom byte resolver (OF-3, when storage moves to S3/Garage). The threat model accepts
    it: the WARC volume is written only by our ingest (content-addressed names, never symlinks) and
    is mounted READ-ONLY into pywb, so exploiting it already requires store-write compromise (the
    attacker would already hold the bytes). See services/web/replay-pywb/README.md.
    """
    return bool(name and _SAFE_WARC_FILENAME_RE.match(name))


def _closest_window(rows: list[dict], closest: str, limit: int | None) -> list[dict]:
    """Keep the ``limit`` rows nearest ``closest`` (true epoch distance), re-sorted ascending.

    pywb's ``RemoteIndexSource`` appends ``&limit=`` (``closest_limit``, default 100) to a
    ``closest`` query and then re-ranks with ``cdx_sort_closest`` server-side. We mirror pywb's
    ``FileIndexSource._iter_closest``: return the nearest window so even a large capture history
    yields the nearest capture, and re-sort it ascending by ``timestamp`` so pywb's
    ``sorted_input`` fast-path stays valid. Ties break toward the earlier timestamp — the same
    rule as ``replay.resolve_capture`` and ``cdx_sort_closest`` (earlier position wins).
    """
    from .replay import _ts14_to_epoch  # local import avoids a cdx<->replay import cycle

    target = _ts14_to_epoch(closest)
    ordered = sorted(
        rows,
        key=lambda r: (abs(_ts14_to_epoch(r["timestamp"]) - target), r["timestamp"], r["urlkey"]),
    )
    if limit is not None and limit >= 0:
        ordered = ordered[:limit]
    return sorted(ordered, key=lambda r: (r["urlkey"], r["timestamp"]))


def run_internal_cdx(
    session: Session, q: CdxQuery, *, closest: str | None = None
) -> list[dict]:
    """Public-only CDX rows for pywb's ``RemoteIndexSource`` (A-S2, binding R1).

    pywb is ANONYMOUS public ingress, so this applies the SAME filter as anonymous ``/cdx`` —
    ``published`` + ``visibility='public'`` — **before** nearest selection and pagination, PLUS a
    ``published``-storage join so unpublished bytes are never range-read. Private/unlisted and
    unpublished captures are therefore INVISIBLE here (private replay is a separate, authenticated
    v1-deferred flow — it is NOT served through this endpoint). ``filename`` is restricted to a
    safe basename (``require_safe_filename``) so pywb's ``PrefixResolver`` cannot be walked — or
    glob-matched — out of the WARC root; that guard runs inside ``run_cdx`` BEFORE collapse/offset/
    limit, so an ineligible row never consumes a pagination slot.
    """
    rows = run_cdx(
        session,
        replace(q, limit=None, offset=0) if closest else q,
        anonymous=True,
        require_published_storage=True,
        require_safe_filename=True,
    )
    if closest:
        rows = _closest_window(rows, closest, q.limit)
    return _bare_repeats_as_their_original(session, rows)


def _status_only_digest(status: int | None) -> str | None:
    """``response_headers_digest`` of a header block holding only ``HTTP/1.1 <status> OK``."""
    if status is None:
        return None
    return "sha256:" + hashlib.sha256(f"HTTP/1.1 {status} OK\r\n\r\n".encode()).hexdigest()


def _bare_repeats_as_their_original(session: Session, rows: list[dict]) -> list[dict]:
    """Hand pywb the ORIGINAL's record for a repeat capture that has no headers of its own.

    A site import writes "the same bytes again" as a revisit record holding a status line and
    nothing else. pywb replays a revisit with the revisit's own headers, so such a capture went out
    with no ``Content-Type`` at all, and a browser refuses an untyped style sheet or script: pages
    whose files were repeats rendered unstyled. Such a row is pointed at the record of the capture
    it repeats (same bytes, with the headers they were served with) and listed with that capture's
    type; its address and moment stay its own.

    Only for a repeat whose header block is a bare status line, with the status of its original (a repeat that
    recorded its own headers keeps them), and only when the original could itself be listed here:
    public, published, on published storage, not hidden, under a safe file name. Otherwise the row
    is left as it was.
    """
    # A row is one WARC record: the file it is in and where it starts name it exactly.
    bare = {
        (r["filename"], int(r["offset"]))
        for r in rows
        if r["mimetype"] == "warc/revisit" and r["offset"].isdigit()
    }
    if not bare:
        return rows
    original = aliased(Capture)
    own_file = aliased(StorageObject)
    by_row: dict[tuple[str, int], tuple] = {}
    wanted = sorted(bare)
    for at in range(0, len(wanted), 500):
        found = (
            session.query(
                own_file.storage_key, Capture.warc_offset, Capture.response_headers_digest,
                original.mime, original.status, original.warc_offset,
                original.warc_record_length, StorageObject.storage_key,
            )
            .join(own_file, Capture.warc_segment_id == own_file.id)
            .join(original, Capture.refers_to_capture_id == original.capture_id)
            .join(StorageObject, original.warc_segment_id == StorageObject.id)
            .filter(
                tuple_(own_file.storage_key, Capture.warc_offset).in_(wanted[at:at + 500]),
                Capture.record_type == "revisit",
                Capture.response_headers_digest.is_not(None),
                original.record_type != "revisit",
                original.published.is_(True),
                original.visibility == "public",
                original.mime.is_not(None),
                original.warc_offset.is_not(None),
                original.warc_record_length.is_not(None),
                StorageObject.status == "published",
            )
        )
        for cond in _exclusion_conditions(session, original):
            found = found.filter(cond)
        for key, offset, headers, o_mime, o_status, o_offset, o_length, o_key in found.all():
            # The index keeps no status or type for a repeat, only a digest of its header block.
            # A block that is exactly "the original's status, and nothing else" is the bare
            # repeat. (One with no HTTP block at all has no digest: replay already gives it the
            # original's headers.)
            if headers != _status_only_digest(o_status):
                continue
            if not _safe_warc_filename(o_key or "-"):
                continue
            by_row[(key, offset)] = (o_mime, o_status, o_offset, o_length, o_key)
    out = []
    for r in rows:
        is_repeat = r["mimetype"] == "warc/revisit" and r["offset"].isdigit()
        swap = by_row.get((r["filename"], int(r["offset"]))) if is_repeat else None
        if swap is None:
            out.append(r)
            continue
        o_mime, o_status, o_offset, o_length, o_key = swap
        out.append({
            **r,
            "mimetype": o_mime,
            "statuscode": "-" if o_status is None else str(o_status),
            "offset": str(o_offset),
            "length": str(o_length),
            "filename": o_key,
        })
    return out


def format_cdxj(rows: list[dict]) -> str:
    """Project rows to CDXJ lines (``urlkey timestamp {json}``) that pywb's ``CDXObject`` parses.

    ``CDXObject`` (``warcserver/index/cdxobject.py``) auto-detects a JSON third field, so this is
    the same shape as our golden ``fixtures/synth/synthetic.cdxj``. ``offset``+``filename`` are
    always emitted (pywb needs them to range-read bytes); ``status`` is omitted for revisit /
    status-less rows (as ``warc/revisit`` carries no HTTP status, CONTRACT §4).
    """
    lines: list[str] = []
    for r in rows:
        obj: dict[str, str] = {"url": r["original"], "mime": r["mimetype"]}
        if r.get("statuscode", "-") != "-":
            obj["status"] = r["statuscode"]
        obj["digest"] = r["digest"]
        obj["length"] = r["length"]
        obj["offset"] = r["offset"]
        obj["filename"] = r["filename"]
        lines.append(f'{r["urlkey"]} {r["timestamp"]} {json.dumps(obj)}')
    return "\n".join(lines) + ("\n" if lines else "")
