"""Backfill a site from the Internet Archive's Wayback Machine (operator CLI).

    python -m ia_foss_web.backfill example.com [--from 2001 --to 2008] [--estimate] [--no-ingest]

1. Lists the site's captures from web.archive.org's CDX (count + advertised sizes) — ``--estimate``
   stops here, before any capture bytes are fetched.
2. Fetches each DISTINCT payload once, raw (``id_`` = the archived bytes, no rewriting), and writes a
   WARC: a ``response`` record per distinct ``(url, digest)``, a ``revisit`` record for each repeat
   (CONTRACT §2: every capture record is preserved even when the payload dedups).
3. Ingests that WARC with ``source='backfill'``.

Outbound requests go ONLY to ``https://web.archive.org`` — the host is fixed in code; the site name
is a validated hostname that appears in the query/path, and redirects are never followed. So this
cannot be pointed at an arbitrary or internal address. Polite by construction: one request at a
time, a delay between requests, ``Retry-After`` honoured on 429/503.

Being rate limited makes an import slower, not incomplete: a "slow down" answer (429/503) does not
use up a capture's attempts; the client waits (as long as asked, doubling while it keeps
happening, at most ``MAX_SLOW_WAIT`` at a time), widens the delay between requests, and asks
again — for as long as it takes. An import is never cut short because web.archive.org was busy;
it is stopped only by being cancelled (each wait checks for that). ``patience`` exists for the
live estimate, where a person is waiting for an answer: there, after that many seconds of
"slow down", the client stops asking (:class:`RateLimited`).
"""

from __future__ import annotations

import argparse
import base64
import datetime as _dt
import hashlib
import io
import json
import math
import os
import re
import sys
import time
import zlib
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

import httpx
from surt import surt
from warcio.archiveiterator import ArchiveIterator
from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

WAYBACK = "https://web.archive.org"
USER_AGENT = "ia-foss-backfill/0.1"
_HOST_RE = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
_TS_RE = re.compile(r"^\d{14}$")
_ORIG_PREFIX = "x-archive-orig-"
# Hop-by-hop / framing headers of the ORIGINAL response: the body we store is already de-chunked and
# exactly as long as it is, so these would describe bytes that are no longer framed that way.
_DROP = {"transfer-encoding", "content-length", "connection", "keep-alive"}
# One capture is held in memory while it is written, so this bounds what an import can cost the
# server. 256 MB takes in the game demos and video clips old sites handed out.
MAX_CAPTURE_BYTES = 256 * 1024 * 1024
# A response may take this long, plus the time its size needs at SLOWEST_BYTES_PER_SECOND: a big
# file gets the minutes it needs, a response that dribbles in is still given up on.
MAX_REQUEST_SECONDS = 120.0
SLOWEST_BYTES_PER_SECOND = 128 * 1024
# After a "slow down": the longest single wait, and the widest delay between requests.
MAX_SLOW_WAIT = 900.0
MAX_SLOW_DELAY = 30.0
_REASON = {200: "OK", 301: "Moved Permanently", 302: "Found", 304: "Not Modified", 404: "Not Found"}


def normalize_site(raw: str) -> str:
    """A bare hostname (``example.com``) from a hostname or URL; raises ``ValueError`` otherwise."""
    s = raw.strip().lower()
    s = re.sub(r"^[a-z][a-z0-9+.-]*://", "", s).split("/", 1)[0].split(":", 1)[0]
    s = s.removeprefix("www.")
    if not _HOST_RE.match(s):
        raise ValueError(f"not a site name: {raw!r}")
    return s


@dataclass(frozen=True)
class Target:
    """What to import, in archive.org's own address forms:

    ``example.com`` or ``*.example.com``  the whole site, subdomains included (``domain``)
    ``example.com/page.html``             that one address (``exact``)
    ``example.com/dir/*``                 everything under a path (``prefix``)

    Every capture in scope is kept, whatever its status — as archive.org itself holds them.
    """

    host: str
    url: str
    match_type: str

    @property
    def label(self) -> str:
        if self.match_type == "domain":
            return self.host
        return self.url + ("*" if self.match_type == "prefix" else "")

    @property
    def slug(self) -> str:
        return re.sub(r"[^a-z0-9.-]+", "_", self.label.lower()).strip("_")[:80]


def parse_target(raw: str) -> Target:
    """Parse a site or address into a :class:`Target`; raises ``ValueError`` if it is neither."""
    s = re.sub(r"^[a-z][a-z0-9+.-]*://", "", (raw or "").strip(), flags=re.I)
    if len(s) > 2000 or re.search(r"[\s\x00-\x1f\x7f]", s):
        raise ValueError(f"not a site or address: {raw!r}")
    whole_site = s.startswith("*.")
    if whole_site:
        s = s[2:]
    hostport, slash, path = s.partition("/")
    host = normalize_site(hostport)
    if whole_site or not slash or path in ("", "*"):
        return Target(host, host, "domain")
    if path.endswith("*"):
        return Target(host, f"{host}/{path[:-1]}", "prefix")
    return Target(host, f"{host}/{path}", "exact")


@dataclass(frozen=True)
class CdxRow:
    urlkey: str
    timestamp: str
    original: str
    mimetype: str
    statuscode: str
    digest: str
    length: int


@dataclass
class Fetched:
    """One raw playback response from the Wayback Machine."""

    status: int
    headers: list[tuple[str, str]]
    body: bytes
    # The connection closed before the announced length arrived. The Wayback Machine replays the
    # ORIGINAL Content-Length even when the stored body is shorter (common on old redirects), so
    # this is trusted only when the bytes received hash to the digest the index lists.
    truncated: bool = False
    # Not the stored bytes: a redirect put back together from what the index and the Wayback say
    # about it. Such a record is never the "first copy" that later captures are repeats of.
    rebuilt: bool = False


class Unfetchable(Exception):  # noqa: N818 — reads as what it is
    """One capture could not be fetched; ``reason`` says why, in words fit to show a person."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class RateLimited(Unfetchable):
    """web.archive.org kept asking to slow down for longer than the client's patience."""

    def __init__(self) -> None:
        super().__init__("web.archive.org kept asking to slow down")


# A fetcher returns the capture, or says why not: ``None`` (no reason known) or :class:`Unfetchable`.
Fetcher = Callable[[CdxRow], Fetched | None]


def parse_cdx(text: str) -> list[CdxRow]:
    rows = []
    for line in text.splitlines():
        p = line.split(" ")
        if len(p) < 7 or not _TS_RE.match(p[1]) or not p[2].startswith(("http://", "https://")):
            continue
        rows.append(CdxRow(p[0], p[1], p[2], p[3], p[4], p[5], int(p[6]) if p[6].isdigit() else 0))
    rows.sort(key=lambda r: (r.urlkey, r.timestamp))
    return rows


@dataclass
class Estimate:
    captures: int
    urls: int
    to_fetch: int
    advertised_bytes: int
    first: str | None
    last: str | None

    def seconds(self, delay: float) -> float:
        return self.to_fetch * (delay + 0.6)


def estimate(rows: list[CdxRow]) -> Estimate:
    distinct: dict[tuple[str, str], int] = {}
    for r in rows:
        # as write_warc fetches them: a capture once per distinct bytes, every redirect on its own
        repeats = r.digest and r.digest != "-" and r.statuscode not in _REDIRECTS
        same = r.digest if repeats else f"@{r.timestamp}"
        distinct.setdefault((r.urlkey, same), r.length)
    return Estimate(
        captures=len(rows),
        urls=len({r.urlkey for r in rows}),
        to_fetch=len(distinct),
        advertised_bytes=sum(distinct.values()),
        first=min((r.timestamp for r in rows), default=None),
        last=max((r.timestamp for r in rows), default=None),
    )


def original_headers(fetched: Fetched) -> list[tuple[str, str]]:
    """The ORIGINAL response headers, rebuilt from the playback's ``x-archive-orig-*`` set."""
    out = []
    for name, value in fetched.headers:
        low = name.lower()
        if not low.startswith(_ORIG_PREFIX):
            continue
        orig = name[len(_ORIG_PREFIX):]
        if orig.lower() in _DROP or not orig:
            continue
        out.append((orig, value))
    # A captured redirect comes back as a redirect, its Location in the answer's own headers and
    # pointed at the Wayback's copy of where it led: the address it named is inside that.
    if 300 <= fetched.status < 400 and not any(n.lower() == "location" for n, _ in out):
        there = next((v for n, v in fetched.headers if n.lower() == "location"), "").strip()
        inside = _WAYBACK_COPY_RE.match(there)
        if inside:
            out.append(("Location", inside.group(1)))
    # The Wayback hands out a capture's bytes exactly as they were sent, still compressed, and
    # says so in a header of its own answer rather than an x-archive-orig-* one; without
    # Content-Encoding the stored page replays as gzip gibberish.
    for name in ("Content-Type", "Content-Encoding"):
        if not any(n.lower() == name.lower() for n, _ in out):
            value = next((v for n, v in fetched.headers if n.lower() == name.lower()), None)
            if value:
                out.append((name, value))
    out.append(("Content-Length", str(len(fetched.body))))
    return out


def _sha1_b32(body: bytes) -> str:
    return base64.b32encode(hashlib.sha1(body).digest()).decode("ascii")


def _warc_date(ts14: str) -> str:
    d = _dt.datetime.strptime(ts14, "%Y%m%d%H%M%S").replace(tzinfo=_dt.UTC)
    return d.strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass
class BackfillStats:
    responses: int = 0
    revisits: int = 0
    failed: int = 0
    digest_mismatches: int = 0
    bytes: int = 0
    problems: list[str] = field(default_factory=list)
    # Every capture that is NOT in the WARC: {"url", "timestamp", "why"}. ``failed == len(missing)``.
    missing: list[dict] = field(default_factory=list)
    # The fetcher gave up on a rate limit: the captures after that point were not asked for.
    rate_limited: bool = False


class Stopped(Exception):
    """Raised inside :func:`write_warc` when ``should_stop`` asks it to stop (a cancelled job)."""


def write_warc(
    rows: Iterable[CdxRow],
    fetch: Fetcher,
    out,
    *,
    log: Callable[[str], None] = lambda _m: None,
    progress: Callable[[int, BackfillStats], None] = lambda _n, _s: None,
    should_stop: Callable[[], bool] = lambda: False,
    kept: list[dict] | None = None,
    wrote: Callable[[dict], None] | None = None,
) -> BackfillStats:
    """Write ``rows`` to the WARC stream ``out``: one fetch per distinct ``(urlkey, digest)``.

    Carrying on a run that was cut off: ``kept`` lists the records ``out`` already holds (from
    :func:`salvage_warc`), and ``wrote(entry)`` is called after each record has been written and
    flushed, with what a later ``kept`` needs. A row whose record is kept is not fetched again.

    ``progress(rows_done, stats)`` is called after every row; ``should_stop()`` is asked before
    every row and ends the run with :class:`Stopped`.

    A capture that cannot be fetched is recorded in ``stats.missing`` with the reason and the run
    goes on. Once ``fetch`` raises :class:`RateLimited` nothing more is fetched: repeats of
    captures already written are still recorded, the rest are listed as missing.
    """
    writer = WARCWriter(out, gzip=True)
    stats = BackfillStats()
    done = 0
    # (urlkey, cdx digest) -> (target uri, WARC-Date, computed sha1, the Content-* headers) of the
    # response record written
    seen: dict[tuple[str, str], tuple[str, str, str, list[tuple[str, str]]]] = {}
    # Records already in ``out``, by the index row each was written for. Rows that are listed
    # twice are matched one to one, in the order they were written (the response first).
    have: dict[tuple, list[dict]] = {}
    for e in kept or []:
        have.setdefault(_row_id(e["k"], e["ts"], e["u"], e["d"], e["s"]), []).append(e)
        if e["t"] == "response":
            stats.responses += 1
            stats.bytes += int(e.get("n") or 0)
            if e["d"] and e["d"] != "-" and e["s"] not in _REDIRECTS:
                # An older run's journal names only the type ("ct"), not every Content-* header.
                described = e.get("h") or ([["Content-Type", e["ct"]]] if e.get("ct") else [])
                seen.setdefault(
                    (e["k"], e["d"]),
                    (e["u"], _warc_date(e["ts"]), e["sha1"], [tuple(h) for h in described]),
                )
        else:
            stats.revisits += 1

    def record(row: CdxRow, kind: str, rec, **more) -> None:
        writer.write_record(rec)
        if wrote is None:
            return
        out.flush()
        wrote({
            "t": kind, "k": row.urlkey, "ts": row.timestamp, "u": row.original, "d": row.digest,
            "s": row.statuscode, "end": out.tell(), **more,
        })

    def missed(row: CdxRow, why: str) -> None:
        stats.failed += 1
        stats.missing.append({"url": row.original, "timestamp": row.timestamp, "why": why})
        stats.problems.append(f"{row.original}@{row.timestamp}: {why}")
        log(f"{row.timestamp} skipped ({why}) {row.original}")

    for row in rows:
        if should_stop():
            raise Stopped
        progress(done, stats)
        done += 1
        mine = have.get(_row_id(row.urlkey, row.timestamp, row.original, row.digest, row.statuscode))
        if mine:
            mine.pop(0)  # written before the restart
            continue
        date = _warc_date(row.timestamp)
        provenance = f"{WAYBACK}/web/{row.timestamp}id_/{row.original}"
        # No digest in the index means nothing says two captures are the same: fetch each one.
        # Nor is a redirect ever a repeat: its body is usually empty, so redirects at an address
        # share a digest, but where each sends the reader (Location) is in its headers, and those
        # differ from one redirect to the next. (Some carry a whole page as well: sent_page.py.)
        has_digest = bool(row.digest) and row.digest != "-" and row.statuscode not in _REDIRECTS
        key = (row.urlkey, row.digest)
        first = seen.get(key) if has_digest else None
        if first is not None:
            status = row.statuscode if row.statuscode.isdigit() else "200"
            # The same bytes again, so the same headers describing them (Content-Type,
            # Content-Encoding, ...). Replay answers a repeat with the repeat's own headers:
            # without a type a browser refuses a style sheet or script, without the encoding it
            # shows compressed bytes as gibberish. An older run's journal may name nothing: then
            # the index's type is used, when it names one.
            described = list(first[3])
            listed = row.mimetype if "/" in row.mimetype else None
            typed = any(n.lower() == "content-type" for n, _ in described)
            if not typed and listed and listed != "warc/revisit":
                described.append(("Content-Type", listed))
            ctype = next((v for n, v in described if n.lower() == "content-type"), None)
            rec = writer.create_revisit_record(
                row.original,
                f"sha1:{first[2]}",
                first[0],
                first[1],
                http_headers=StatusAndHeaders(f"{status} OK", described, protocol="HTTP/1.1"),
                warc_headers_dict={"WARC-Date": date, "WARC-Source-URI": provenance},
            )
            record(row, "revisit", rec, sha1=first[2])
            stats.revisits += 1
            continue
        if stats.rate_limited:
            missed(row, RateLimited().reason)
            continue
        try:
            fetched = fetch(row)
        except RateLimited as exc:
            stats.rate_limited = True
            missed(row, exc.reason)
            continue
        except Unfetchable as exc:
            missed(row, exc.reason)
            continue
        if fetched is None:
            missed(row, "could not be fetched")
            continue
        status = int(row.statuscode) if row.statuscode.isdigit() else fetched.status
        sha1 = _sha1_b32(fetched.body)
        if fetched.truncated and sha1 != row.digest:
            missed(row, "the download was cut short")
            continue
        if row.digest and row.digest != "-" and sha1 != row.digest and not fetched.rebuilt:
            stats.digest_mismatches += 1
            stats.problems.append(f"{row.original}@{row.timestamp}: digest {sha1} != {row.digest}")
        headers = original_headers(fetched)
        ctype = next((v for n, v in headers if n.lower() == "content-type"), None)
        http = StatusAndHeaders(
            f"{status} {_REASON.get(status, 'Status')}", headers, protocol="HTTP/1.1"
        )
        rec = writer.create_warc_record(
            row.original,
            "response",
            payload=io.BytesIO(fetched.body),
            http_headers=http,
            warc_headers_dict={
                "WARC-Date": date,
                "WARC-Payload-Digest": f"sha1:{sha1}",
                "WARC-Source-URI": provenance,
            },
        )
        # What a repeat of these bytes copies: the headers describing them, but not their length
        # (a repeat's record carries no body; replay takes the length from the original's).
        described = [
            (n, v) for n, v in headers
            if n.lower().startswith("content-") and n.lower() != "content-length"
        ]
        record(row, "response", rec, sha1=sha1, n=len(fetched.body), ct=ctype, h=described)
        if not fetched.rebuilt and has_digest:
            seen[key] = (row.original, date, sha1, described)
        stats.responses += 1
        stats.bytes += len(fetched.body)
        log(f"{row.timestamp} {status} {len(fetched.body):>8} {row.original}")
    progress(done, stats)
    return stats


def _row_id(urlkey: str, timestamp: str, original: str, digest: str, statuscode: str) -> tuple:
    return (urlkey, timestamp, original, digest, statuscode)


def _member_ends(fh) -> list[int]:
    """Where each COMPLETE gzip member of ``fh`` ends. Stops at the first member that is cut off
    or damaged (zlib checks every member's CRC-32 and length), so nothing after it is counted."""
    ends: list[int] = []
    offset = 0
    d = zlib.decompressobj(31)
    buf = b""
    while True:
        if not buf:
            buf = fh.read(1 << 20)
            if not buf:
                break
        try:
            d.decompress(buf, 1 << 20)  # the output is not needed; cap what one call makes
        except zlib.error:
            break
        rest = d.unused_data if d.eof else d.unconsumed_tail
        offset += len(buf) - len(rest)
        buf = rest
        if d.eof:
            ends.append(offset)
            d = zlib.decompressobj(31)
    return ends


def read_journal(journal: Path) -> list[dict]:
    """The entries of a partial WARC's journal, up to the first line that is not whole."""
    entries: list[dict] = []
    try:
        raw = journal.read_bytes()
    except OSError:
        return entries
    for line in raw.split(b"\n")[:-1]:  # a line counts only once its newline is there
        try:
            e = json.loads(line)
            if e["t"] not in ("response", "revisit") or not isinstance(e["end"], int):
                break
            _row_id(e["k"], e["ts"], e["u"], e["d"], e["s"])
            _warc_date(e["ts"])
            if not isinstance(e["sha1"], str):
                break
        except (ValueError, KeyError, TypeError):
            break
        entries.append(e)
    return entries


def fsync_dir(directory: Path) -> None:
    """Make a file's creation, renaming or removal in ``directory`` survive a power cut."""
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def salvage_warc(warc: Path, journal: Path) -> list[dict] | None:
    """Make a WARC that was being written when the engine stopped fit to carry on with.

    The writer puts every record in its own gzip member and, once the record is flushed, adds a
    line to ``journal`` saying which index row it was for and where it ends. Here the file is cut
    back to the last record that is whole AND journalled, the journal is cut to match, and what
    is left is read back and compared with the journal record by record (kind, address, date,
    digests). Returns the journal entries of the records kept (possibly none), or ``None`` when
    the file cannot be trusted; the caller then throws it away and starts from nothing.

    Never leaves a broken record behind: a member that is cut off or fails its checksum, and
    everything after it, is removed.
    """
    try:
        with open(warc, "rb") as fh:
            ends = _member_ends(fh)
        entries = read_journal(journal)
        keep = 0
        while keep < len(entries) and keep < len(ends) and entries[keep]["end"] == ends[keep]:
            keep += 1
        entries = entries[:keep]
        cut = ends[keep - 1] if keep else 0
        with open(warc, "r+b") as fh:
            fh.truncate(cut)
            fh.flush()
            os.fsync(fh.fileno())
        tmp = journal.with_name(journal.name + ".tmp")
        with open(tmp, "w", encoding="utf-8") as jh:
            for e in entries:
                jh.write(json.dumps(e, separators=(",", ":")) + "\n")
            jh.flush()
            os.fsync(jh.fileno())
        tmp.replace(journal)
        fsync_dir(journal.parent)
        # Read it back the way the indexer will. Any surprise means: do not use this file.
        responses: set[tuple[str, str, str]] = set()
        n = 0
        with open(warc, "rb") as fh:
            for rec in ArchiveIterator(fh, check_digests="raise"):
                if n >= len(entries):
                    return None
                e = entries[n]
                n += 1
                uri = rec.rec_headers.get_header("WARC-Target-URI")
                date = rec.rec_headers.get_header("WARC-Date")
                payload = rec.rec_headers.get_header("WARC-Payload-Digest")
                if (rec.rec_type, uri, date) != (e["t"], e["u"], _warc_date(e["ts"])):
                    return None
                if payload != f"sha1:{e['sha1']}":
                    return None
                if rec.rec_type == "response":
                    responses.add((uri, date, e["sha1"]))
                else:
                    # A repeat must point at a response that is in this very file.
                    ref = (
                        rec.rec_headers.get_header("WARC-Refers-To-Target-URI"),
                        rec.rec_headers.get_header("WARC-Refers-To-Date"),
                        e["sha1"],
                    )
                    if ref not in responses:
                        return None
                while rec.raw_stream.read(1 << 20):  # to the end, so the digests are checked
                    pass
        return entries if n == len(entries) else None
    except Exception:  # noqa: BLE001 — unreadable in any way = not trusted
        return None


class WaybackClient:
    """The only thing here that touches the network — and only ``web.archive.org``."""

    def __init__(
        self,
        delay: float = 1.0,
        retries: int = 4,
        sleep=time.sleep,
        log: Callable[[str], None] = lambda _m: None,
        patience: float = math.inf,
    ) -> None:
        self.delay = delay
        self.retries = retries
        # Seconds of "slow down" waits, with nothing getting through, before giving up. Unlimited
        # for imports: a busy web.archive.org makes an import slower, never shorter.
        self.patience = patience
        self._base_delay = delay
        self._slow_streak = 0
        self._slow_waited = 0.0
        self._sleep = sleep
        self._log = log
        # How a back-off wait is spent. A job replaces this to show the wait and stay cancellable.
        self.pause: Callable[[float], None] = sleep
        self._http = httpx.Client(
            base_url=WAYBACK,
            follow_redirects=False,
            timeout=httpx.Timeout(30.0, connect=20.0),
            headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"},
        )

    def close(self) -> None:
        self._http.close()

    def _slow_down(self, status: int, retry_after: str | None) -> None:
        """web.archive.org said "slow down": wait (longer each time in a row) and widen the delay
        between requests. Raises :class:`RateLimited` when it has gone on past ``patience``."""
        wait = min(_retry_after(retry_after, 20.0) * 2 ** min(self._slow_streak, 10), MAX_SLOW_WAIT)
        if self._slow_waited + wait > self.patience:
            self._log(f"  web.archive.org answered {status} again; giving up on the rest")
            raise RateLimited
        self._slow_streak += 1
        self._slow_waited += wait
        self.delay = min(max(self.delay * 2, 2.0), max(MAX_SLOW_DELAY, self._base_delay))
        self._log(f"  web.archive.org answered {status}; waiting {wait:.0f}s")
        self.pause(wait)

    def _got_through(self) -> None:
        self._slow_streak = 0
        self._slow_waited = 0.0
        self.delay = max(self._base_delay, self.delay * 0.9)

    def _get(self, path: str, params: dict | None = None) -> httpx.Response:
        """One GET, or :class:`Unfetchable` saying why not. Network errors and 502/504 are tried
        ``retries`` times; a "slow down" (429/503) is waited out without using up a try."""
        attempt = 0
        while attempt < self.retries:
            started = time.monotonic()
            try:
                with self._http.stream("GET", path, params=params) as resp:
                    own_answer = "x-archive-src" not in resp.headers
                    if resp.status_code in (429, 503) and own_answer:
                        self._slow_down(resp.status_code, resp.headers.get("retry-after"))
                        continue
                    if resp.status_code in (502, 504) and own_answer:
                        attempt += 1
                        wait = _retry_after(resp.headers.get("retry-after"), 20.0 * attempt)
                        self._log(f"  web.archive.org answered {resp.status_code}; waiting {wait:.0f}s")
                        self.pause(wait)
                        continue
                    self._got_through()
                    body = bytearray()
                    cut_short = False
                    try:
                        for chunk in resp.iter_raw():
                            body += chunk
                            if len(body) > MAX_CAPTURE_BYTES:
                                raise Unfetchable("larger than this archive imports")
                            # The per-read timeout does not bound a response that dribbles in.
                            allowed = MAX_REQUEST_SECONDS + len(body) / SLOWEST_BYTES_PER_SECOND
                            if time.monotonic() - started > allowed:
                                raise httpx.ReadTimeout("response took too long")
                    except httpx.RemoteProtocolError:
                        # A real playback that ended early: hand back what arrived; the caller
                        # keeps it only if it matches the index digest (see Fetched.truncated).
                        if "x-archive-src" not in resp.headers:
                            raise
                        cut_short = True
                    resp._content = bytes(body)  # noqa: SLF001 — raw (undecoded) bytes on purpose
                    resp.extensions["cut_short"] = cut_short
                    return resp
            except httpx.HTTPError as exc:
                attempt += 1
                wait = 10.0 * attempt
                self._log(f"  {type(exc).__name__} from web.archive.org; waiting {wait:.0f}s")
                self.pause(wait)
        raise Unfetchable("web.archive.org did not answer")

    def cdx(
        self, target: Target, from_ts: str | None = None, to_ts: str | None = None
    ) -> list[CdxRow]:
        params = {"url": target.url, "matchType": target.match_type, "limit": "200000"}
        if from_ts:
            params["from"] = from_ts
        if to_ts:
            params["to"] = to_ts
        try:
            resp = self._get("/cdx/search/cdx", params)
        except RateLimited as exc:
            raise RuntimeError(
                "web.archive.org is asking everyone to slow down right now. Try again later."
            ) from exc
        except Unfetchable as exc:
            raise RuntimeError("web.archive.org capture index is not reachable right now") from exc
        if resp.status_code != 200:
            raise RuntimeError("web.archive.org capture index is not reachable right now")
        text = resp.content.decode("utf-8", "replace")
        if text.lstrip().startswith("<"):
            raise RuntimeError("web.archive.org capture index is temporarily offline")
        return parse_cdx(text)

    def fetch(self, row: CdxRow) -> Fetched:
        """This capture's raw bytes, or :class:`Unfetchable` saying why not."""
        self._sleep(self.delay)
        resp = self._get(f"/web/{row.timestamp}id_/{row.original}")
        # The Wayback files some captures under a tidied address (a trailing slash added, the
        # host in lower case) and answers the address from its own index with a redirect to the
        # very same capture. Follow that; a redirect to another moment is a different capture.
        for _ in range(2):
            same = _same_capture_redirect(resp, row)
            if same is None:
                break
            self._sleep(self.delay)
            resp = self._get(same)
        # A real playback carries x-archive-src (the source WARC). Without it this is the Wayback's
        # own answer (redirect to another capture, error page) — not this capture's bytes.
        if "x-archive-src" not in resp.headers:
            # A capture that was itself a redirect (an old http address sending on to https) is
            # never handed out as bytes: the Wayback sends the reader on to a capture of where it
            # led. What it was is still known — its status from the index, its destination from
            # that answer — so it is kept as that redirect, with an empty body.
            led_to = _redirect_capture_target(resp, row)
            if led_to is None:
                raise Unfetchable("web.archive.org does not hand out this capture")
            return Fetched(
                int(row.statuscode), [(f"{_ORIG_PREFIX}Location", led_to)], b"", rebuilt=True
            )
        return Fetched(
            resp.status_code,
            list(resp.headers.multi_items()),
            resp.content,
            truncated=bool(resp.extensions.get("cut_short")),
        )


def estimate_site(raw_site: str, from_ts: str | None, to_ts: str | None, delay: float = 1.0) -> dict:
    """Live estimate for the import page: a CDX listing only — no capture bytes are fetched."""
    target = parse_target(raw_site)
    # Someone is waiting for this answer: do not sit out a long "slow down".
    client = WaybackClient(delay=delay, retries=2, patience=20.0)
    try:
        est = estimate(client.cdx(target, from_ts, to_ts))
    finally:
        client.close()
    return {
        "site": target.label,
        "captures": est.captures,
        "urls": est.urls,
        "to_fetch": est.to_fetch,
        "bytes": est.advertised_bytes,
        "seconds": round(est.seconds(delay)),
        "first": est.first,
        "last": est.last,
    }


_SAME_CAPTURE_RE = re.compile(r"^(?:https?://web\.archive\.org)?(/web/(\d{14})id_/(\S+))$")
_REDIRECTS = ("301", "302", "303", "307", "308")


def _same_capture_redirect(resp: httpx.Response, row: CdxRow) -> str | None:
    """The path a Wayback redirect points at, when it is this same capture under another spelling
    of its address; ``None`` for a real playback or a redirect to a different capture."""
    if "x-archive-src" in resp.headers or str(resp.status_code) not in _REDIRECTS:
        return None
    # A capture that was itself a redirect is told apart from where it led by nothing but the
    # address, and http and https share a key: never follow for those (see fetch).
    if row.statuscode in _REDIRECTS:
        return None
    found = _SAME_CAPTURE_RE.match(resp.headers.get("location", "").strip())
    if found is None or found.group(2) != row.timestamp:
        return None
    try:
        if surt(found.group(3)) != surt(row.original):
            return None
    except Exception:  # noqa: BLE001 — an address the canonicalizer cannot read is not "the same"
        return None
    return found.group(1)


_WAYBACK_COPY_RE = re.compile(
    r"^(?:https?://web\.archive\.org)?/web/\d{1,14}(?:[a-z]{2}_)?/(https?://\S+)$", re.I
)
_ANY_CAPTURE_RE = re.compile(r"^(?:https?://web\.archive\.org)?/web/\d{14}id_/(https?://\S+)$")


def _redirect_capture_target(resp: httpx.Response, row: CdxRow) -> str | None:
    """Where a capture the index lists as a redirect led, read from the Wayback's own redirect to
    a capture of that address; ``None`` when this is not such a capture."""
    if row.statuscode not in _REDIRECTS or str(resp.status_code) not in _REDIRECTS:
        return None
    found = _ANY_CAPTURE_RE.match(resp.headers.get("location", "").strip())
    if found is None or found.group(1) == row.original:
        return None
    return found.group(1)


def _retry_after(value: str | None, default: float) -> float:
    try:
        return min(max(float(value), 1.0), 600.0) if value else default
    except ValueError:
        return default


def _human(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n} B"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m ia_foss_web.backfill",
        description="Copy a site's captures from web.archive.org into this archive.",
    )
    parser.add_argument(
        "site",
        help="example.com (whole site), example.com/page (one address) or example.com/dir/* (a path)",
    )
    parser.add_argument("--from", dest="from_ts", help="earliest capture (YYYY[MMDD…])")
    parser.add_argument("--to", dest="to_ts", help="latest capture (YYYY[MMDD…])")
    parser.add_argument("--estimate", action="store_true", help="only count; fetch no captures")
    parser.add_argument("--delay", type=float, default=1.0, help="seconds between fetches (min 0.5)")
    parser.add_argument("--out", help="directory for the WARC (default: the WARC store dir)")
    parser.add_argument("--collection", default="backfill", help="web collection slug")
    parser.add_argument(
        "--visibility", default="public", choices=["public", "unlisted", "private"]
    )
    parser.add_argument("--no-ingest", action="store_true", help="write the WARC but do not index it")
    args = parser.parse_args(argv)

    target = parse_target(args.site)
    site = target.label
    def say(msg: str) -> None:
        print(msg, flush=True)

    client = WaybackClient(delay=max(args.delay, 0.5), log=say)
    try:
        rows = client.cdx(target, args.from_ts, args.to_ts)
        est = estimate(rows)
        say(
            f"{site}: {est.captures} captures of {est.urls} URLs, {est.first}–{est.last}; "
            f"{est.to_fetch} distinct to fetch (~{_human(est.advertised_bytes)} compressed), "
            f"about {est.seconds(client.delay) / 60:.0f} min"
        )
        if args.estimate or not rows:
            return 0

        from .config import settings  # late: --estimate needs no database/store config

        out_dir = Path(args.out or settings.warc_store_dir or ".")
        out_dir.mkdir(parents=True, exist_ok=True)
        stamp = _dt.datetime.now(_dt.UTC).strftime("%Y%m%d%H%M%S")
        final = out_dir / f"backfill-{target.slug}-{stamp}.warc.gz"
        partial = final.with_suffix(".gz.partial")
        with open(partial, "wb") as fh:
            stats = write_warc(rows, client.fetch, fh, log=say)
        partial.rename(final)
    finally:
        client.close()

    print(
        f"wrote {final}: {stats.responses} responses, {stats.revisits} revisits, "
        f"{stats.failed} failed, {stats.digest_mismatches} digest mismatches, {_human(stats.bytes)}"
    )
    for p in stats.problems[:20]:
        print(f"  ! {p}")
    if args.no_ingest:
        return 0

    from .ingest import ingest_stored
    from .session import get_sessionmaker

    with get_sessionmaker()() as session:
        ing = ingest_stored(
            session, final, collection_slug=args.collection, visibility=args.visibility,
            source="backfill",
        )
    for k, v in ing.as_dict().items():
        print(f"{k}: {v}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
