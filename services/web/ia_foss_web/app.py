"""FastAPI app for the WEB engine.

Serves the public CDX projection (CONTRACT §4) over the live Postgres
``web.capture`` index (D16′). Replay (``/web/*`` rewritten content) is served by
a SEPARATE pywb WSGI process (D15) and is never imported here.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import io
import ipaddress
import logging
import re
import time

from fastapi import Body, Depends, FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse
from sqlalchemy.orm import Session
from starlette.background import BackgroundTask

from . import (
    __version__,
    backfill_jobs,
    capture_export,
    exclusions,
    offline_copy,
    savejobs,
    savepage,
    sent_page,
    shot,
    sources,
    wacz,
)
from .backfill import estimate_site
from .cdx import (
    DEFAULT_FIELDS,
    CdxQuery,
    count_public_captures,
    format_cdxj,
    format_json,
    format_text,
    run_cdx,
    run_internal_cdx,
)
from .config import settings, validate_public_origins
from .models import SaveJob, SaveLog, Screenshot, StorageObject
from .replay import (
    IDENTITY_MODS,
    IDENTITY_SECURITY_HEADERS,
    CorruptStore,
    archived_redirect,
    build_identity_headers,
    parse_head,
    read_identity,
    reconstruct_target,
    resolve_capture,
    valid_timestamp,
)
from .savelog import SAVE_LOG_KEEP_DAYS, SAVE_PENDING, SAVE_PENDING_MINUTES  # noqa: F401
from .savelog import admit_save as _admit_save
from .savelog import finish_save as _finish_save
from .session import get_session
from .sitesearch import normalize_keyword, run_collections_of, run_site_search
from .textdiff import build_diff
from .warcstore import WarcStore, WarcStoreError, store_from_settings

# A request's database session, handed back when the endpoint returns rather than when its
# response has been sent: a WARC record streamed to pywb must not hold a connection meanwhile.
_DB = Depends(get_session, scope="function")

logger = logging.getLogger(__name__)

# Fail closed in public mode until replay-origin isolation exists (replay-security §1,§4).
# Runs at import, so `uvicorn ia_foss_web.app:app` refuses to boot in public mode.
validate_public_origins(settings)

app = FastAPI(
    title="IA-FOSS WEB engine",
    version=__version__,
    description="Wayback clone control/index API. Owns the Postgres `web` schema (CONTRACT §3).",
)

# Address ranges this engine answers nothing to (the screenshot gate's network: the engine calls
# the gate, never the other way round). A range that cannot be read stops the engine from
# starting, rather than leaving the door open.
_DENIED = [
    ipaddress.ip_network(part.strip(), strict=False)
    for part in (settings.deny_clients or "").split(",")
    if part.strip()
]

def _is_denied(host: str | None, denied: list | None = None) -> bool:
    """True when ``host`` (a caller's address) is in a refused range."""
    try:
        peer = ipaddress.ip_address(host or "")
    except ValueError:
        return False
    # The same IPv4 caller, however the socket spells it.
    peer = getattr(peer, "ipv4_mapped", None) or peer
    return any(peer.version == net.version and peer in net for net in (_DENIED if denied is None else denied))


if _DENIED:

    @app.middleware("http")
    async def _refuse_denied_clients(request: Request, call_next):  # noqa: ANN001, ANN202
        if _is_denied(request.client.host if request.client else None):
            return PlainTextResponse("not found", status_code=404)
        return await call_next(request)


# Default public CDX fields, in order (CONTRACT §4).
CDX_DEFAULT_FIELDS = DEFAULT_FIELDS

_warc_store: WarcStore | None = None
_single_origin_warned = False


def get_warc_store() -> WarcStore | None:
    """Process-wide WarcStore (local directory or S3 bucket), None if unconfigured."""
    if _warc_store is not None:  # a store injected by tests
        return _warc_store
    return store_from_settings()


def _warn_single_origin_once() -> None:
    global _single_origin_warned
    if not _single_origin_warned:
        _single_origin_warned = True
        logger.warning(
            "Serving raw id_ replay in SINGLE-ORIGIN self-host mode. Raw archived bytes are "
            "served same-site; this is safe for self-host but MUST NOT be exposed publicly "
            "without the three-distinct-origin topology (replay-security §1)."
        )


@app.get("/healthz")
def healthz() -> dict[str, str]:
    """Liveness probe. No DB access — reports the service identity only."""
    return {"status": "ok", "service": settings.service_name, "version": __version__}


def _split_fields(raw: str | None) -> tuple[str, ...]:
    if not raw:
        return DEFAULT_FIELDS
    parts = [p for chunk in raw.split(",") for p in chunk.split()]
    parts = [p for p in parts if p]
    return tuple(parts) or DEFAULT_FIELDS


def _parse_int(raw: str | None) -> int | None:
    if raw is None or raw == "":
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _build_query(request: Request) -> CdxQuery:
    qp = request.query_params
    fl = _split_fields(qp.get("fl"))
    limit = _parse_int(qp.get("limit"))
    offset = _parse_int(qp.get("offset")) or 0
    return CdxQuery(
        url=qp.get("url"),
        match_type=qp.get("matchType"),
        from_ts=qp.get("from"),
        to_ts=qp.get("to"),
        limit=limit,
        offset=offset,
        fl=fl,
        filters=tuple(qp.getlist("filter")),
        collapse=tuple(qp.getlist("collapse")),
        output=qp.get("output", "text"),
    )


def _cdx_response(request: Request, session: Session) -> Response:
    q = _build_query(request)
    rows = run_cdx(session, q, anonymous=True)
    if q.output == "json":
        # IA CDX returns an array-of-arrays, never a JSON error envelope (§1).
        return JSONResponse(content=format_json(rows, q.fl))
    return PlainTextResponse(content=format_text(rows, q.fl))


@app.get("/cdx/search/cdx")
def cdx_search(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """Public CDX endpoint (CONTRACT §4), reading live ``web.capture``."""
    return _cdx_response(request, session)


@app.get("/web/cdx/search/cdx")
def cdx_search_web_alias(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """Alias for ``/cdx/search/cdx`` (CONTRACT §4)."""
    return _cdx_response(request, session)


@app.get("/internal/cdx")
def internal_cdx(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL, trusted CDX feed for pywb's ``RemoteIndexSource`` (A-S2, D16′).

    **Backend-only — MUST NOT be exposed on the public ingress.** The Caddy edge routes no public
    hostname here; it is reachable only on the internal backend network (``web-engine:8081``)
    by the co-located pywb process. It is nonetheless PUBLIC-ONLY by construction (binding R1):
    even though the caller is trusted, pywb is anonymous public ingress, so this returns only
    ``published`` + ``visibility='public'`` + ``published``-storage rows, filtered **before**
    nearest selection and pagination — private/unlisted/unpublished captures are invisible here.

    Emits CDXJ (``urlkey timestamp {json}``, always incl. ``offset``+``filename``) that pywb's
    ``CDXObject`` parses. ``closest`` (pywb's nearest-capture param) drives a true-epoch-distance
    window so the nearest capture survives pagination; pywb re-ranks with ``cdx_sort_closest``.
    """
    q = _build_query(request)
    raw_closest = request.query_params.get("closest")
    closest = raw_closest if (raw_closest and valid_timestamp(raw_closest)) else None
    rows = run_internal_cdx(session, q, closest=closest)
    # text/x-cdxj — pywb reads the body, not the content-type; explicit for debuggability.
    return PlainTextResponse(content=format_cdxj(rows), media_type="text/x-cdxj")


@app.get("/internal/cdx-as-sent")
def internal_cdx_as_sent(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL, like ``/internal/cdx``: the index of the ``sent`` replay collection, where a
    redirect that also sent a page is listed as that page (sent_page.py)."""
    q = _build_query(request)
    raw_closest = request.query_params.get("closest")
    closest = raw_closest if (raw_closest and valid_timestamp(raw_closest)) else None
    rows = sent_page.as_sent_rows(session, get_warc_store(), run_internal_cdx(session, q, closest=closest))
    return PlainTextResponse(content=format_cdxj(rows), media_type="text/x-cdxj")


_RANGE = re.compile(r"^bytes=(\d+)-(\d*)$")


# --- WARC files kept in items (sources.py, CONTRACT §11.1) ------------------------------------


def _internal_caller_ok(request: Request) -> bool:
    """The items service's shared secret, when one is configured (compose always sets it)."""
    want = settings.internal_token
    if not want:
        return True
    import hmac

    got = request.headers.get("x-ia-internal-token") or ""
    return hmac.compare_digest(got.encode(), want.encode())


_SHA256 = re.compile(r"^[0-9a-f]{64}$")


@app.put("/internal/sources/{source_id}/file")
async def internal_source_file(source_id: str, request: Request) -> Response:
    """The bytes of an item's WARC file: ``?generation=&identifier=&filename=&visibility=``,
    headers ``x-sha256`` and ``content-length``. Checked, stored, then indexed by the worker."""
    if not _internal_caller_ok(request):
        return JSONResponse(status_code=401, content={"error": "not allowed"})
    if sources.is_own(source_id):
        return JSONResponse(status_code=400, content={"error": "bad source id"})
    q = request.query_params
    sha = (request.headers.get("x-sha256") or "").lower()
    length = request.headers.get("content-length") or ""
    gen = q.get("generation") or ""
    if not _SHA256.match(sha) or not length.isdigit() or not gen.isdigit():
        return JSONResponse(status_code=400, content={"error": "bad request"})
    meta = {
        "sha256": sha,
        "identifier": q.get("identifier"),
        "filename": q.get("filename"),
        "visibility": q.get("visibility"),
    }
    return await _take_file(request, source_id, int(gen), meta, int(length), sha)


@app.put("/internal/web-files")
async def internal_web_file_add(request: Request) -> Response:
    """INTERNAL: a .warc, .warc.gz or .wacz added straight to the Wayback from the import page
    (``?filename=&visibility=``, header ``content-length``); no item behind it. Answers the file's
    row once it is stored; its pages are then read and shown by the worker."""
    if not _internal_caller_ok(request):
        return JSONResponse(status_code=401, content={"error": "not allowed"})
    q = request.query_params
    length = request.headers.get("content-length") or ""
    filename = (q.get("filename") or "").strip()
    if not length.isdigit() or not filename:
        return JSONResponse(status_code=400, content={"error": "bad request"})
    meta = {"sha256": None, "identifier": None, "filename": filename, "visibility": q.get("visibility")}
    return await _take_file(request, sources.new_own_id(), 1, meta, int(length), None)


@app.get("/internal/web-files")
def internal_web_files(request: Request, session: Session = _DB) -> Response:  # noqa: B008
    """INTERNAL: files added straight to the Wayback, newest first."""
    if not _internal_caller_ok(request):
        return JSONResponse(status_code=401, content={"error": "not allowed"})
    return JSONResponse(content={"files": sources.list_own(session)})


@app.delete("/internal/web-files/{source_id}")
def internal_web_file_remove(
    source_id: str, request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL: take a file added straight to the Wayback out again, with its pages."""
    if not _internal_caller_ok(request):
        return JSONResponse(status_code=401, content={"error": "not allowed"})
    try:
        sources.remove_own(session, source_id)
    except sources.SourceError as exc:
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})
    return JSONResponse(content={"ok": True})


async def _take_file(
    request: Request, source_id: str, gen: int, meta: dict, size: int, sha: str | None
) -> Response:
    from starlette.concurrency import run_in_threadpool

    from .session import get_sessionmaker

    if size > settings.upload_max_bytes:
        return JSONResponse(status_code=413, content={"error": "this file is larger than this archive takes"})
    maker = get_sessionmaker()

    def begin() -> str:
        with maker() as session:
            return sources.begin_receive(session, source_id, gen, meta)

    try:
        incoming = sources._incoming_dir()  # before anything is noted: no row left "receiving"
        token = await run_in_threadpool(begin)
    except sources.SourceError as exc:
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})
    try:
        return await _receive(request, maker, source_id, token, incoming, size, sha)
    except Exception:  # noqa: BLE001 — never leave the row "receiving" with nobody sending
        logger.exception("taking WARC file %s failed", source_id)
        await run_in_threadpool(lambda: _abandon(maker, source_id, token, "the file could not be kept"))
        return JSONResponse(status_code=500, content={"error": "the file could not be kept"})


async def _receive(
    request: Request, maker, source_id: str, token: str, incoming, size: int, sha: str | None
) -> Response:
    from starlette.concurrency import run_in_threadpool

    tmp = incoming / f"{source_id}-{token}.part"
    h = hashlib.sha256()
    got = 0
    try:
        with open(tmp, "wb") as fh:
            async for chunk in request.stream():
                got += len(chunk)
                if got > size:
                    break
                h.update(chunk)
                fh.write(chunk)
    except Exception:  # noqa: BLE001 — the sender went away
        tmp.unlink(missing_ok=True)
        await run_in_threadpool(lambda: _abandon(maker, source_id, token, "the file did not arrive whole"))
        return JSONResponse(status_code=400, content={"error": "the file did not arrive whole"})
    if got != size or (sha is not None and h.hexdigest() != sha):
        tmp.unlink(missing_ok=True)
        await run_in_threadpool(lambda: _abandon(maker, source_id, token, "the file did not arrive whole"))
        return JSONResponse(status_code=400, content={"error": "the file did not arrive whole"})

    def finish() -> dict:
        with maker() as session:
            return sources.finish_receive(session, source_id, token, tmp)

    try:
        return JSONResponse(content=await run_in_threadpool(finish))
    except sources.SourceError as exc:
        note, status = str(exc), exc.status
        await run_in_threadpool(lambda: _abandon(maker, source_id, token, note))
        return JSONResponse(status_code=status, content={"error": note})


def _abandon(maker, source_id: str, token: str, note: str) -> None:
    with maker() as session:
        sources.abandon_receive(session, source_id, token, note)


@app.post("/internal/sources/sync")
def internal_sources_sync(
    request: Request, body: dict = Body(...), session: Session = _DB  # noqa: B008
) -> Response:
    """``{rows: [{id, generation, desired: publish|withdraw|forget, visibility}]}`` → each row's state."""
    if not _internal_caller_ok(request):
        return JSONResponse(status_code=401, content={"error": "not allowed"})
    rows = body.get("rows") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        return JSONResponse(status_code=400, content={"error": "rows must be a list"})
    return JSONResponse(content={"rows": sources.sync(session, rows)})


@app.get("/internal/sources/{source_id}/sites")
def internal_source_sites(
    source_id: str, request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL: the sites an item's WARC file has pages from, so the import page can link to them."""
    if not _internal_caller_ok(request):
        return JSONResponse(status_code=401, content={"error": "not allowed"})
    return JSONResponse(content={"sites": sources.sites_of(session, source_id)})


@app.get("/internal/warc/{name}")
def internal_warc(
    name: str, request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL byte source for pywb: a byte range of one published WARC file.

    **Backend-only, like ``/internal/cdx``** — no public hostname routes here. pywb asks for the
    offset and length the internal CDX feed gave it, so replay reads the same bytes whether the
    files are on local disk or in a bucket, and pywb never holds storage credentials.
    """
    store = get_warc_store()
    if store is None:
        return PlainTextResponse("no WARC store configured", status_code=503)
    if "/" in name or "\\" in name or name.startswith("."):
        return PlainTextResponse("not found", status_code=404)
    as_sent = sent_page.capture_of(name)
    if as_sent is not None:
        built = sent_page.record_for(session, store, as_sent)
        if built is None:
            return PlainTextResponse("not found", status_code=404)
        return _byte_range(request, len(built), lambda start, n: iter([built[start:start + n]]))
    known = (
        session.query(StorageObject.size)
        .filter(StorageObject.storage_key == name, StorageObject.status == "published")
        .first()
    )
    if known is None:
        return PlainTextResponse("not found", status_code=404)
    return _byte_range(request, int(known[0]), lambda start, n: store.iter_range(name, start, n))


def _byte_range(request: Request, total: int, read) -> Response:
    """Answer with the byte range the request asks for (all of it when none) of ``total``
    bytes; ``read(start, length)`` gives them."""
    start, end, status = 0, total - 1, 200
    header = request.headers.get("range")
    if header:
        m = _RANGE.match(header.strip())
        if not m:
            return PlainTextResponse("bad range", status_code=416)
        start = int(m.group(1))
        end = min(int(m.group(2)), total - 1) if m.group(2) else total - 1
        if start > end:
            return PlainTextResponse(
                "range not satisfiable", status_code=416, headers={"content-range": f"bytes */{total}"}
            )
        status = 206
    length = end - start + 1
    try:
        body = read(start, length)
    except WarcStoreError:
        return PlainTextResponse("not found", status_code=404)
    headers = {"content-length": str(length), "accept-ranges": "bytes"}
    if status == 206:
        headers["content-range"] = f"bytes {start}-{end}/{total}"
    return StreamingResponse(
        body, status_code=status, headers=headers, media_type="application/octet-stream"
    )


_capture_count: tuple[float, int] | None = None


@app.get("/internal/capture-count")
def internal_capture_count(session: Session = _DB) -> Response:  # noqa: B008
    """INTERNAL: how many captures visitors can see, for the count under the home page's Web tile.
    Counting a large archive takes a while, so the answer is reused for five minutes."""
    global _capture_count
    now = time.monotonic()
    if _capture_count is None or now - _capture_count[0] > 300:
        _capture_count = (now, count_public_captures(session))
    return JSONResponse(content={"captures": _capture_count[1]})


@app.get("/internal/storage")
def internal_storage(session: Session = _DB) -> Response:  # noqa: B008
    """INTERNAL: where saved web pages are kept, how much they take up and how much room the disk
    has left. With S3 the free space is not known here, but what is in use still is: it is counted
    from this archive's own records, not asked of the store. Shown to administrators by the web app.

    ``usedBytes`` is the size of the stored files. ``savers`` is, per account, the pages it asked to
    save and their size as downloaded (so the two do not add up to each other: stored files are
    compressed and shared, and imports and crawls have no account)."""
    import shutil

    from sqlalchemy import func

    backend = "s3" if (settings.warc_backend or "").strip().lower() == "s3" else "local"
    out: dict = {"backend": backend, "kept": bool(settings.warc_store_dir)}
    try:
        used, files = session.query(
            func.coalesce(func.sum(StorageObject.size), 0), func.count(StorageObject.id)
        ).one()
        out["usedBytes"] = str(int(used))
        out["files"] = int(files)
        total = func.coalesce(func.sum(SaveLog.bytes), 0)
        rows = (
            session.query(SaveLog.actor, total, func.count(SaveLog.id))
            .filter(SaveLog.outcome == 200, SaveLog.actor.isnot(None))
            .group_by(SaveLog.actor)
            .order_by(total.desc())
            .limit(200)
            .all()
        )
        out["savers"] = [{"actor": a, "bytes": str(int(b)), "saves": int(n)} for a, b, n in rows]
    except Exception:  # the room left on the disk is still worth showing
        session.rollback()
        logging.getLogger(__name__).exception("storage figures")
    if backend == "local" and settings.warc_store_dir:
        try:
            usage = shutil.disk_usage(settings.warc_store_dir)
            out["freeBytes"] = str(usage.free)
            out["totalBytes"] = str(usage.total)
        except OSError:
            pass
    return JSONResponse(content=out)


@app.get("/internal/backfill/estimate")
def internal_backfill_estimate(request: Request) -> Response:
    """INTERNAL (never routed by the public edge): what importing ``site`` from web.archive.org
    would cost — capture count, distinct payloads, advertised bytes. Lists the remote capture index
    only; fetches no capture. The only outbound host is web.archive.org (fixed in ``backfill.py``).
    The web app calls this server-side after its own admin check."""
    qp = request.query_params
    digits = re.compile(r"^\d{4,14}$")
    from_ts = qp.get("from") if digits.match(qp.get("from") or "") else None
    to_ts = qp.get("to") if digits.match(qp.get("to") or "") else None
    try:
        return JSONResponse(content=estimate_site(qp.get("site") or "", from_ts, to_ts))
    except ValueError:
        return JSONResponse(status_code=400, content={"error": "Enter a site or address, e.g. example.com"})
    except RuntimeError as exc:
        return JSONResponse(status_code=502, content={"error": str(exc)})


_TS_ARG = re.compile(r"^\d{4,14}$")


def _resume_backfill_queue() -> None:
    """Pick the import queue back up; its worker puts jobs cut off by a restart back in the queue
    (backfill_jobs.resume_interrupted). Never blocks boot."""
    try:
        backfill_jobs.startup()
    except Exception:  # noqa: BLE001
        logger.exception("could not resume the backfill queue")


def _stop_backfill_queue() -> None:
    """The engine is stopping: the running import goes back to the queue with what it has."""
    try:
        backfill_jobs.shutdown()
    except Exception:  # noqa: BLE001
        logger.exception("could not stop the backfill queue cleanly")


def _resume_save_queue() -> None:
    """Carry on with the saves that were waiting or under way. Never blocks boot."""
    try:
        savejobs.startup()
    except Exception:  # noqa: BLE001
        logger.exception("could not resume the save queue")


def _stop_save_queue() -> None:
    try:
        savejobs.shutdown()
    except Exception:  # noqa: BLE001
        logger.exception("could not stop the save queue cleanly")


def _start_sources() -> None:
    try:
        sources.start_worker()
    except Exception:  # noqa: BLE001
        logger.exception("could not start the uploaded-WARC worker")


app.router.on_startup.append(_start_sources)
app.router.on_shutdown.append(sources.stop_worker)
app.router.on_startup.append(_resume_backfill_queue)
app.router.on_shutdown.append(_stop_backfill_queue)
app.router.on_startup.append(_resume_save_queue)
app.router.on_shutdown.append(_stop_save_queue)


_export_hits: dict[str, tuple[int, int]] = {}  # visitor -> (minute, count)


def _export_over_pace(visitor: str, per_minute: int, now: float | None = None, cost: int = 1) -> bool:
    """Count one raw download for ``visitor`` (``cost`` of them: a page with what it shows reads
    many captures); True when they are over this minute's allowance."""
    if per_minute <= 0:
        return False
    minute = int((time.time() if now is None else now) // 60)
    seen_minute, count = _export_hits.get(visitor, (minute, 0))
    count = count + cost if seen_minute == minute else cost
    _export_hits[visitor] = (minute, count)
    if len(_export_hits) > 20000:  # forget visitors from earlier minutes
        for k in [k for k, (m, _) in _export_hits.items() if m != minute]:
            del _export_hits[k]
    return count > per_minute


@app.post("/internal/save")
def internal_save(body: dict = Body(...), session: Session = _DB) -> Response:  # noqa: B008
    """INTERNAL: Save Page Now — fetch ``{url, save_errors?, actor?, daily_limit?}`` from the live
    web and publish it. The web app calls this after its own sign-in/role check; the public edge
    never routes ``/internal/``. Every outbound request is confined to public addresses
    (savepage.py). Each request is recorded with who asked and what came of it."""
    url = body.get("url") if isinstance(body, dict) else None
    url = url if isinstance(url, str) else ""
    actor = body.get("actor") if isinstance(body, dict) else None
    actor = actor[:255] if isinstance(actor, str) and actor else None
    # A per-account daily allowance, when the web app asks for one (it does for ordinary members
    # on a public archive, never for staff).
    daily = body.get("daily_limit") if isinstance(body, dict) else None
    daily = daily if isinstance(daily, int) and not isinstance(daily, bool) and daily > 0 else None

    entry, used = _admit_save(session, actor, url, daily)
    if entry is None:
        return JSONResponse(
            status_code=429,
            content={
                "error": f"You have saved {used} pages in the last 24 hours, which is the limit "
                "here. Try again later."
            },
        )
    try:
        out = savepage.save_page(session, url, save_errors=body.get("save_errors") is not False)
    except savepage.SaveError as exc:
        _finish_save(session, entry, exc.status, note=str(exc))
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})
    except Exception:
        _finish_save(session, entry, 500, note="unexpected failure")
        raise
    _finish_save(session, entry, 200, timestamp=out.get("timestamp"), size=out.get("bytes"))
    out.pop("outlinks", None)  # only a save job follows links
    return JSONResponse(content=out)


# --- Save Page Now jobs (savejobs.py). INTERNAL: the web app calls these after its own checks of
# who is asking; it never passes on what a browser sent as ``actor``. -------------------------

_ULID = re.compile(r"^[0-9A-HJKMNP-TV-Z]{26}$")


def _job_error(exc: Exception) -> Response:
    return JSONResponse(status_code=getattr(exc, "status", 400), content={"error": str(exc)})


@app.get("/internal/save/options")
def internal_save_options() -> Response:
    """What a save can do on this archive right now: follow links, take a screenshot."""
    return JSONResponse(content=savejobs.capabilities())


@app.post("/internal/save/jobs")
def internal_save_job_start(body: dict = Body(...), session: Session = _DB) -> Response:  # noqa: B008
    """Queue a save: ``{url, actor, daily_limit?, pace?: {count, seconds}, save_errors?, outlinks?,
    screenshot?, block_ads?, keep?, mail?, mail_wacz?, mail_to?}``. An address that cannot be
    saved, or a limit that is used up, is answered here and now."""
    try:
        return JSONResponse(status_code=201, content={"job": savejobs.create_job(session, body)})
    except savejobs.JobError as exc:
        return _job_error(exc)


@app.get("/internal/save/jobs/{job_id}")
def internal_save_job(job_id: str, session: Session = _DB) -> Response:  # noqa: B008
    try:
        return JSONResponse(content={"job": savejobs.get_job(session, job_id)})
    except savejobs.JobError as exc:
        return _job_error(exc)


@app.post("/internal/save/jobs/{job_id}/cancel")
def internal_save_job_cancel(job_id: str, session: Session = _DB) -> Response:  # noqa: B008
    try:
        return JSONResponse(content={"job": savejobs.cancel_job(session, job_id)})
    except savejobs.JobError as exc:
        return _job_error(exc)


@app.get("/internal/save/jobs/{job_id}/wacz")
def internal_save_job_wacz(job_id: str, session: Session = _DB) -> Response:  # noqa: B008
    """The captures of one finished save as a WACZ file (wacz.py). Built for this request and
    removed when it has been sent."""
    job = session.get(SaveJob, job_id) if _ULID.match(job_id) else None
    if job is None:
        return JSONResponse(status_code=404, content={"error": "No such save."})
    if savejobs.wacz_until(job) is None:
        return JSONResponse(
            status_code=410 if job.status == "done" else 409,
            content={"error": "This download is no longer available."
                     if job.status == "done" else "This save has not finished."},
        )
    try:
        path = wacz.build(session, job)
    except wacz.WaczError as exc:
        return _job_error(exc)
    stamp = next((p.get("timestamp") for p in job.pages if p.get("timestamp")), job.id)
    return FileResponse(
        path, media_type="application/wacz", filename=f"saved-pages-{stamp}.wacz",
        background=BackgroundTask(lambda: path.unlink(missing_ok=True)),
    )


@app.get("/internal/save/mine")
def internal_saved_pages(
    actor: str = "", limit: int = 50, before: str = "", session: Session = _DB  # noqa: B008
) -> Response:
    """One account's own list of pages it saved. The web app passes the signed-in account."""
    if not savejobs.is_account(actor):
        return JSONResponse(content={"pages": [], "next": None})
    before = before if _ULID.match(before) else ""
    return JSONResponse(content=savejobs.list_saved(session, actor, limit, before or None))


@app.delete("/internal/save/mine/{entry_id}")
def internal_saved_page_remove(
    entry_id: str, actor: str = "", session: Session = _DB  # noqa: B008
) -> Response:
    """Take one page off an account's list. The capture stays."""
    ok = savejobs.is_account(actor) and savejobs.remove_saved(session, actor, entry_id)
    return JSONResponse(status_code=200 if ok else 404, content={"removed": bool(ok)})


@app.delete("/internal/save/mine")
def internal_saved_pages_forget(actor: str = "", session: Session = _DB) -> Response:  # noqa: B008
    """An account was deleted: drop its list."""
    n = savejobs.forget_account(session, actor) if savejobs.is_account(actor) else 0
    return JSONResponse(content={"removed": n})


@app.post("/internal/save/mail/due")
def internal_save_mail_due(limit: int = 1, session: Session = _DB) -> Response:  # noqa: B008
    """Finished saves whose email has not been sent, each handed out with a lease. One at a
    time unless asked otherwise: a lease starts when it is handed out, so a sender should not
    hold more than it is about to send."""
    return JSONResponse(content={"jobs": savejobs.mail_due(session, limit)})


@app.post("/internal/save/mail/{job_id}")
def internal_save_mail_done(
    job_id: str, body: dict = Body(...), session: Session = _DB  # noqa: B008
) -> Response:
    """What became of a save's email: ``{lease, outcome: sent|dropped|retry, note?}``."""
    get = lambda k: body.get(k) if isinstance(body.get(k), str) else ""  # noqa: E731
    outcome = get("outcome") if get("outcome") in ("sent", "dropped", "retry") else "retry"
    ok = savejobs.mail_done(session, job_id, get("lease"), outcome, get("note"))
    return JSONResponse(status_code=200 if ok else 409, content={"ok": ok})


@app.get("/internal/screenshot")
def internal_screenshot(
    url: str = "", ts: str = "", session: Session = _DB  # noqa: B008
) -> Response:
    """The picture a browser took of ``url`` when it was saved at ``ts``, as ``image/png``.

    Shown only while the capture itself is: the same rules as replay (published, public, not
    excluded), and not when the address the browser ended up on has been excluded since. The
    bytes were checked to be one plain picture before they were stored and are checked again
    here."""
    from warcio.archiveiterator import ArchiveIterator

    not_found = JSONResponse(status_code=404, content={"error": "not found"})
    if not url or not (len(ts) == 14 and ts.isdigit()) or len(url) > savepage.MAX_URL_LEN:
        return not_found
    capture = resolve_capture(session, url, ts, anonymous=True)
    if capture is None or capture.timestamp != ts:
        return not_found
    pic = (
        session.query(Screenshot)
        .filter(Screenshot.urlkey == capture.urlkey, Screenshot.timestamp == ts)
        .one_or_none()
    )
    store = get_warc_store()
    if pic is None or store is None or exclusions.Rules(session).hidden(pic.final_url):
        return not_found
    try:
        raw = store.read_record(pic.storage_key, int(pic.warc_offset), int(pic.warc_record_length))
        record = next(iter(ArchiveIterator(io.BytesIO(raw))), None)
        if record is None or record.rec_type != "resource":
            return not_found
        png, _w, _h = shot.clean_png(record.content_stream().read(shot.MAX_PNG_BYTES + 1))
    except (WarcStoreError, shot.BadPicture, OSError):
        logger.exception("screenshot of %s at %s could not be read", url, ts)
        return not_found
    return Response(
        content=png, media_type="image/png",
        headers={"x-content-type-options": "nosniff", "cache-control": "no-store"},
    )


@app.get("/internal/saves")
def internal_saves(
    limit: int = 50, actor: str = "", session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL: the most recent save requests, newest first. The web app checks the caller is
    staff; the public edge never routes ``/internal/``."""
    q = session.query(SaveLog)
    if actor:
        q = q.filter(SaveLog.actor == actor)
    rows = q.order_by(SaveLog.created_at.desc(), SaveLog.id.desc()).limit(max(1, min(limit, 200))).all()
    return JSONResponse(
        content={
            "saves": [
                {
                    "at": r.created_at.astimezone(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "actor": r.actor,
                    "url": r.url,
                    "outcome": r.outcome,
                    "timestamp": r.timestamp,
                    "bytes": r.bytes,
                    "note": r.note,
                }
                for r in rows
            ]
        }
    )


@app.get("/web/excluded")
def web_excluded(url: str = "", session: Session = _DB) -> Response:  # noqa: B008
    """Whether an address is excluded from this archive (so the page can say so, instead of
    claiming it was never captured). The reason and who asked are NOT disclosed here."""
    excluded = bool(url) and exclusions.is_excluded(session, url)
    note = exclusions.public_note_for(session, url) if excluded else ""
    return JSONResponse(content={"excluded": excluded, "note": note})


@app.get("/internal/exclusions")
def internal_exclusions(session: Session = _DB) -> Response:  # noqa: B008
    """INTERNAL: every exclusion, active and lifted. The web app checks the caller is staff."""
    return JSONResponse(content={"exclusions": exclusions.list_exclusions(session)})


@app.get("/internal/sites")
def internal_sites(
    q: str = "",
    limit: int = 50,
    offset: int = 0,
    sort: str = "captures",
    origin: str = "",
    session: Session = _DB,  # noqa: B008
) -> Response:
    """INTERNAL: the sites this archive holds (hidden ones too); ``origin``: only captures copied
    from the Wayback (``wayback``), uploaded as files (``uploaded``) or saved here (``saved``). The
    web app checks the caller is staff."""
    return JSONResponse(content=exclusions.list_sites(session, q, limit, offset, sort, origin))


@app.post("/internal/exclusions")
def internal_exclusion_add(body: dict = Body(...), session: Session = _DB) -> Response:  # noqa: B008
    """INTERNAL: exclude ``{scope: page|site|domain, address, reason, actor}``."""
    get = lambda k: body.get(k) if isinstance(body.get(k), str) else ""  # noqa: E731
    try:
        out = exclusions.add_exclusion(
            session, get("scope"), get("address"), get("reason"), get("actor"), get("public_note"),
            get("effect") or "hide",
        )
    except exclusions.ExclusionError as exc:
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})
    return JSONResponse(content=out)


@app.post("/internal/exclusions/{group}/lift")
def internal_exclusion_lift(
    group: str, body: dict = Body(default={}), session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL: lift an exclusion (its captures show again; the record is kept)."""
    actor = body.get("actor") if isinstance(body.get("actor"), str) else ""
    try:
        why = body.get("reason") if isinstance(body.get("reason"), str) else ""
        return JSONResponse(content=exclusions.lift_exclusion(session, group, actor, why))
    except exclusions.ExclusionError as exc:
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})


@app.get("/internal/backfill/jobs")
def internal_backfill_jobs(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL: recent imports from web.archive.org with their progress. ``limit`` (1-500,
    default 25): the web app asks for more when it then keeps only one person's imports."""
    raw = request.query_params.get("limit", "")
    limit = max(1, min(int(raw), 500)) if raw.isdigit() else 25
    return JSONResponse(content={"jobs": backfill_jobs.list_jobs(session, limit)})


@app.post("/internal/backfill/jobs")
async def internal_backfill_start(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL: queue an import of ``{site, from?, to?, anyway?}`` (``anyway``: go past the
    per-import capture limit, after the person was told). The web app calls this after its own
    admin check; the public edge never routes ``/internal/``."""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        body = None
    if not isinstance(body, dict):
        return JSONResponse(status_code=400, content={"error": "Expected a JSON object."})

    def ts(key: str) -> str | None:
        v = body.get(key)
        return v if isinstance(v, str) and _TS_ARG.match(v) else None

    site = body.get("site")
    try:
        job = backfill_jobs.create_job(
            session,
            site if isinstance(site, str) else "",
            ts("from"),
            ts("to"),
            anyway=body.get("anyway") is True,
        )
    except backfill_jobs.JobError as exc:
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})
    return JSONResponse(status_code=201, content={"job": job})


@app.post("/internal/backfill/jobs/clear")
async def internal_backfill_clear(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """INTERNAL: forget imports that have ended. ``{ids: [...]}`` limits it to those; without
    ``ids`` every ended import goes. What the imports brought in is not touched."""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 — no body = everything
        body = None
    ids = body.get("ids") if isinstance(body, dict) else None
    if ids is not None and not (
        isinstance(ids, list) and len(ids) <= 1000 and all(isinstance(i, str) for i in ids)
    ):
        return JSONResponse(status_code=400, content={"error": "ids must be a list of import ids"})
    return JSONResponse(content={"cleared": backfill_jobs.clear_finished(session, ids)})


@app.post("/internal/backfill/jobs/{job_id}/cancel")
def internal_backfill_cancel(
    job_id: str, session: Session = _DB  # noqa: B008
) -> Response:
    try:
        return JSONResponse(content={"job": backfill_jobs.cancel_job(session, job_id)})
    except backfill_jobs.JobError as exc:
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})


@app.get("/web/site-search")
def web_site_search(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """Wayback keyword search: ``GET /web/site-search?q=<word>`` → hosts whose name contains it.

    Public, read-only, same authorization as the anonymous CDX (see ``sitesearch.py``). A query that
    is not a plain keyword returns an empty result list, never an error.
    """
    q = request.query_params.get("q")
    return JSONResponse(
        content={"query": normalize_keyword(q), "results": run_site_search(session, q)}
    )


@app.get("/web/collections-of")
def web_collections_of(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """Which public collections hold captures of ``?url=`` (the Wayback "Collections" tab)."""
    return JSONResponse(
        content={"results": run_collections_of(session, request.query_params.get("url"))}
    )


@app.get("/web/diff-text")
def web_diff_text(
    request: Request, session: Session = _DB  # noqa: B008
) -> Response:
    """Public text diff between two captures of one URL (Changes compare, slice C3).

    ``GET /web/diff-text?url=<orig>&a=<TS14>&b=<TS14>`` → JSON. Resolves each side through the SAME
    public-only path replay uses (nearest published+public capture, revisits to their original) and
    returns a server-computed word-level diff (``segments`` of equal/insert/delete; yellow=removed,
    blue=added). A private/unlisted/unpublished/absent capture or a dangling revisit → honest 404
    (no existence leak, mirroring replay). A non-text capture → ``text_diff_available: false`` (the
    frontend shows the replay frames only). Malformed/missing params → 400, never 500.

    This runs on the trusted APP origin and returns STRUCTURED, escaped text (the frontend renders it
    as text nodes, not HTML), so — unlike raw ``id_`` replay — it does not serve executable archived
    bytes to a document context; it is not gated on the three-origin topology. DoS caps live in
    ``textdiff`` (byte cap in the extractor + token cap before difflib). See ``textdiff.py``.
    """
    qp = request.query_params
    url = (qp.get("url") or "").strip()
    a = qp.get("a")
    b = qp.get("b")
    if not url or not a or not b:
        return JSONResponse(
            {"error": "url, a and b query params are required"}, status_code=400
        )
    if not (len(a) == 14 and a.isdigit() and len(b) == 14 and b.isdigit()):
        # Strict 14-digit TS14 — don't let a padded/garbage ``a=2026`` or ``...405junk`` reach a
        # lookup; the UI only ever links exact 14-digit capture timestamps (CONTRACT §1).
        return JSONResponse({"error": "invalid timestamp"}, status_code=400)
    if not valid_timestamp(a) or not valid_timestamp(b):
        # Impossible calendar dates (e.g. Feb 30) → clean 400, not a 500 (CONTRACT §1).
        return JSONResponse({"error": "invalid timestamp"}, status_code=400)
    if "://" not in url:
        # Match replay's scheme-agnostic SURT lookup: the UI strips the scheme from path URLs.
        url = "https://" + url

    store = get_warc_store()
    if store is None:
        return JSONResponse(
            {"error": "WARC store not configured (set IA_FOSS_WEB_WARC_STORE_DIR)"},
            status_code=503,
        )

    try:
        status, body = build_diff(session, store, url, a, b)
    except (CorruptStore, WarcStoreError) as exc:
        # A read failure here is per-capture (a missing segment file, short read, digest mismatch, a
        # dangling-revisit own record) — the store itself was present (unconfigured → 503 above). It's
        # hidden as a 404, byte-identical to an absent capture, so it's no existence oracle (the read
        # path admits only PUBLIC captures, but we still refuse to distinguish). Logged for the operator.
        logger.error("diff-text capture unreadable for %s a=%s b=%s: %s", url, a, b, exc)
        return JSONResponse({"error": "not in archive"}, status_code=404)
    return JSONResponse(body, status_code=status)


# `/web/{ts}wacz_/{url}` at the download address: the page with what it shows, as a WACZ file
# (capture_export.py). It reads many captures, so it counts as this many raw downloads.
# `/web/{ts}zip_/{url}`: the same page as a folder that opens from disk, made inert (offline_copy.py).
PAGE_EXPORT_MOD = "wacz_"
OFFLINE_COPY_MOD = "zip_"
PAGE_EXPORT_MODS = (PAGE_EXPORT_MOD, OFFLINE_COPY_MOD)
PAGE_EXPORT_COST = 10


def _page_export(session: Session, store, target: str, ts: str, mod: str) -> Response:
    try:
        if mod == OFFLINE_COPY_MOD:
            path, bundle = offline_copy.build(session, store, target, ts)
            media, name = "application/zip", offline_copy.folder_name(bundle) + ".zip"
        else:
            path, bundle = capture_export.build(session, store, target, ts)
            media, name = "application/wacz", capture_export.file_name(bundle)
    except wacz.WaczError as exc:
        return JSONResponse({"error": str(exc)}, status_code=exc.status)
    headers = dict(IDENTITY_SECURITY_HEADERS)
    headers["X-Archive-Missing"] = str(len(bundle.missing))
    return FileResponse(
        path, media_type=media, filename=name,
        headers=headers, background=BackgroundTask(lambda: path.unlink(missing_ok=True)),
    )


# Declared AFTER the exact `/web/cdx/...` and `/web/diff-text` routes so those win; this catch-all is
# the replay path.
@app.get("/web/{head}/{tail:path}")
def web_replay(
    head: str,
    tail: str,  # noqa: ARG001 — real target is rebuilt from the raw path (R4); see below
    request: Request,
    session: Session = _DB,  # noqa: B008
) -> Response:
    """Raw identity replay ``GET /web/{ts}id_/{url}`` (CONTRACT §5, replay-security §4c).

    Only ``id_``/``ir_`` are served here (raw bytes as a forced download). Every rewritten/embed
    modifier and bare replay belongs to the separate pywb process (D15) → 501. Honest 404 and
    authz-denied both return a plain 404 (no existence leak); a captured error page replays with
    its own status and the download headers.
    """
    parsed = parse_head(head)
    if parsed is None or parsed[0] == "*":
        return JSONResponse({"error": "not a replay path"}, status_code=404)
    ts, mod = parsed

    if not valid_timestamp(ts):
        # Impossible calendar date (e.g. Feb 30) — a clean client error, not a 500 (CONTRACT §1).
        return JSONResponse({"error": "invalid timestamp"}, status_code=400)

    if mod not in IDENTITY_MODS and mod not in PAGE_EXPORT_MODS:
        return JSONResponse(
            {
                "error": "rewritten replay is served by the pywb process on the replay origin "
                "(D15, replay-security §1–2)",
                "modifier": mod or "(none)",
            },
            status_code=501,
        )

    # Exporting a capture as the original file can be switched off for the whole archive.
    if not settings.capture_export:
        return JSONResponse({"error": "not found"}, status_code=404)

    # Public mode: raw archived bytes are served ONLY at the download address, the one place that
    # shares nothing with the app (sign-in cookies) or with framed replay. Every response is a
    # forced download with a header set that keeps it inert (build_identity_headers). The edge
    # proxy routes just these paths of that address here and passes its Host through; a request
    # that arrived any other way — the app address, the replay address, another service calling
    # this engine directly — gets the same plain 404 as before. Keyed off ``public_requested()``
    # (not the bare ``public_mode`` flag) so ``IA_MODE=public`` alone is covered; with no download
    # address configured nothing is served (fail closed).
    if settings.public_requested():
        host = (request.headers.get("host") or "").strip().lower()
        if not host or host != settings.download_host():
            return JSONResponse({"error": "not found"}, status_code=404)
        # These requests come straight from the edge proxy, past the items service's own limiter,
        # and each one reads a stored capture: hold every visitor to a pace. The proxy names the
        # visitor (it overwrites that header); nothing else can reach this point in public mode.
        visitor = (request.headers.get("x-ia-client-ip") or "").strip() or "unknown"
        cost = PAGE_EXPORT_COST if mod in PAGE_EXPORT_MODS else 1
        if _export_over_pace(visitor, settings.capture_export_per_minute, cost=cost):
            return JSONResponse(
                {"error": "too many downloads; try again in a minute"},
                status_code=429,
                headers={"Retry-After": "60"},
            )

    store = get_warc_store()
    if store is None:
        return JSONResponse(
            {"error": "WARC store not configured (set IA_FOSS_WEB_WARC_STORE_DIR)"},
            status_code=503,
        )

    raw_path_bytes = request.scope.get("raw_path") or request.url.path.encode("latin-1")
    raw_query = request.scope.get("query_string", b"").decode("latin-1")
    target = reconstruct_target(raw_path_bytes.decode("latin-1"), raw_query)
    if not target:
        return JSONResponse({"error": "no target URL"}, status_code=400)

    if mod in PAGE_EXPORT_MODS:
        return _page_export(session, store, target, ts, mod)

    capture = resolve_capture(session, target, ts, anonymous=True)
    if capture is None:
        # Honest 404 (never captured) OR authz-filtered — indistinguishable by design (no leak).
        return JSONResponse({"error": "not in archive"}, status_code=404)

    try:
        ident = read_identity(session, store, capture)
    except (CorruptStore, WarcStoreError) as exc:
        logger.error("identity replay read failed for %s: %s", capture.capture_id, exc)
        return JSONResponse({"error": "capture unreadable"}, status_code=500)
    if ident is None:
        return JSONResponse({"error": "not in archive"}, status_code=404)

    _warn_single_origin_once()
    headers = build_identity_headers(ident, ts)
    status = ident.status if ident.status is not None else 200
    # A browser never saves the body of a redirect, and without a Location it shows nothing at
    # all. A captured redirect goes on to the download of where it led, on this address (as the
    # Wayback does); one that leads nowhere else is handed out as a file, its status reported.
    # Whatever the redirect carried goes with it, as the Wayback's own answer does: a browser
    # follows the redirect, a tool asking for these bytes gets both (sent_page.py: some sites
    # send a whole page along with their redirect).
    led_to = archived_redirect(ident, capture.urlkey, capture.timestamp, mod)
    if led_to is not None:
        headers["Location"] = led_to
        return Response(content=ident.body, status_code=status, headers=headers)
    if 300 <= status < 400:
        headers["X-Archive-Orig-Status"] = str(status)
        status = 200
    # Content-Type comes from `headers` (the full archived value); passing media_type would let
    # Starlette append a replacement charset (R2-03).
    return Response(content=ident.body, status_code=status, headers=headers)
