"""Save Page Now: capture one live page and what it needs to display (D31 #2, ``source=native``).

A deliberately small fetcher, not a browser: it downloads the page, follows its redirects, then the
stylesheets, scripts, images and icons the page names (and the files those stylesheets name), and
writes everything to one WARC. Pages that build themselves with JavaScript are saved as the server
sent them.

This makes the server fetch an address a user typed, so EVERY request — the page, each redirect hop,
each subresource — goes through :func:`resolve_public`:

* only ``http``/``https``, no credentials in the address;
* the host is resolved here and every address it resolves to must be a public one (no loopback,
  private, link-local, CGNAT, multicast or reserved ranges, v4 or v6);
* the connection is then made to that checked address, with the name sent only as ``Host``/SNI, so
  a second DNS answer cannot redirect the request somewhere private;
* redirects are never followed automatically; each hop is checked again.
"""

from __future__ import annotations

import datetime as _dt
import io
import ipaddress
import re
import socket
import threading
import time
import zlib
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx
from sqlalchemy.orm import Session
from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

from .config import settings
from .exclusions import Rules
from .ingest import ingest_stored

COLLECTION = "save-page-now"
USER_AGENT = "ia-foss-save/0.1 (+self-hosted web archive)"

MAX_URL_LEN = 2000
MAX_REDIRECTS = 5
MAX_RESOURCES = 80  # subresources per save, after the page itself
MAX_OBJECT_BYTES = 15 * 1024 * 1024
MAX_TOTAL_BYTES = 40 * 1024 * 1024
MAX_SECONDS = 45.0  # whole save
REQUEST_SECONDS = 12.0  # one request
MAX_CONCURRENT = 2
MAX_TEXT_BYTES = 5 * 1024 * 1024  # decoded HTML/CSS read for links
MAX_ANCHORS = 5000  # links read from one page before any limit on how many are followed
MAX_TITLE = 300
DNS_SECONDS = 5.0
ALLOWED_PORTS = frozenset({80, 443})
# Ranges that carry an IPv4 address inside an IPv6 one (NAT64, 6to4, Teredo): a translator could
# deliver them to a private IPv4 host, so they are refused whatever `is_global` says.
_EMBEDDED_V4 = tuple(
    ipaddress.ip_network(n) for n in ("64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32")
)

_slots = threading.BoundedSemaphore(MAX_CONCURRENT)

# Courtesy toward the sites being saved, whoever asks: the same address at most once a minute, and
# one site at most HOST_SAVES times per HOST_WINDOW seconds. Kept in this process's memory.
SAME_URL_SECONDS = 60
HOST_SAVES = 15
HOST_WINDOW = 600
_pace_lock = threading.Lock()
_last_url: dict[str, float] = {}
_host_times: dict[str, list[float]] = {}


def check_pace(raw_url: str, now: float | None = None) -> None:
    """Refuse a save that would press one site too hard; otherwise record it."""
    now = time.monotonic() if now is None else now
    # ``raw_url`` is the address as resolve_public normalised it, so spelling variants of one
    # host (a trailing dot, Unicode vs punycode, letter case) share one budget.
    parts = urlsplit(raw_url.strip())
    host = (parts.hostname or "").lower().rstrip(".")
    key = f"{host}{parts.path or '/'}?{parts.query}"
    with _pace_lock:
        if len(_last_url) > 20_000:
            for k in [k for k, t in _last_url.items() if now - t > SAME_URL_SECONDS]:
                del _last_url[k]
            for h in [h for h, ts in _host_times.items() if not ts or now - ts[-1] > HOST_WINDOW]:
                del _host_times[h]
        if now - _last_url.get(key, -1e9) < SAME_URL_SECONDS:
            raise SaveError("This page was saved a moment ago. Try again in a minute.", 429)
        times = [t for t in _host_times.get(host, []) if now - t < HOST_WINDOW]
        if len(times) >= HOST_SAVES:
            raise SaveError(
                "Many pages from this site were saved in the last few minutes. Try again later.", 429
            )
        times.append(now)
        _host_times[host] = times
        _last_url[key] = now


def _pace_key(raw_url: str) -> tuple[str, str]:
    parts = urlsplit(raw_url.strip())
    host = (parts.hostname or "").lower().rstrip(".")
    return host, f"{host}{parts.path or '/'}?{parts.query}"


def pace_wait(raw_url: str, now: float | None = None) -> float:
    """Seconds until :func:`check_pace` would let ``raw_url`` through (0 = now). Records nothing:
    a save that is waiting its turn asks this instead of being refused over and over."""
    now = time.monotonic() if now is None else now
    host, key = _pace_key(raw_url)
    with _pace_lock:
        wait = max(0.0, SAME_URL_SECONDS - (now - _last_url.get(key, -1e9)))
        times = [t for t in _host_times.get(host, []) if now - t < HOST_WINDOW]
        if len(times) >= HOST_SAVES:
            wait = max(wait, HOST_WINDOW - (now - times[-HOST_SAVES]))
        return wait


def charge_host(raw_url: str, now: float | None = None) -> bool:
    """Count one more visit to the site of ``raw_url`` against its budget (the browser that takes
    a screenshot loads the page a second time). False when the site has had its share."""
    now = time.monotonic() if now is None else now
    host, _key = _pace_key(raw_url)
    with _pace_lock:
        times = [t for t in _host_times.get(host, []) if now - t < HOST_WINDOW]
        if len(times) >= HOST_SAVES:
            return False
        times.append(now)
        _host_times[host] = times
        return True


EXCLUDED = "This address has been excluded from this archive, so it cannot be saved."
NOT_SAVED = "New copies of this address are not being saved in this archive."
NOT_ON_LIST = "This archive only saves pages from a chosen list of sites, and this one is not on it."


class SaveError(Exception):
    """A save that cannot proceed; ``status`` is the HTTP status the engine answers with."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class Resolved:
    url: str  # normalised absolute URL
    scheme: str
    host: str
    port: int
    ip: str
    target: str  # path + query


Resolver = Callable[[str, int], list[str]]


_dns_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="save-dns")


def _system_resolver(host: str, port: int) -> list[str]:
    """The system resolver, bounded: a slow name server cannot hold a save (or a worker) open."""
    for attempt in (1, 2):
        future = _dns_pool.submit(socket.getaddrinfo, host, port, type=socket.SOCK_STREAM)
        try:
            infos = future.result(timeout=DNS_SECONDS)
        except FutureTimeout:
            future.cancel()
            raise OSError("name lookup timed out") from None
        except socket.gaierror as exc:
            # "Try again" is the resolver saying the failure is temporary: ask once more
            # before telling someone a site that exists could not be found.
            if attempt == 1 and exc.errno == socket.EAI_AGAIN:
                continue
            raise
        return [info[4][0] for info in infos]
    raise OSError("name lookup failed")  # pragma: no cover - loop always returns or raises


def _is_public(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    if isinstance(addr, ipaddress.IPv6Address) and any(addr in net for net in _EMBEDDED_V4):
        return False
    return addr.is_global and not addr.is_multicast


def resolve_public(raw: str, resolver: Resolver = _system_resolver) -> Resolved:
    """Validate ``raw`` and resolve it to ONE public address to connect to, or raise SaveError."""
    if not isinstance(raw, str) or not raw.strip() or len(raw) > MAX_URL_LEN:
        raise SaveError("Enter a web address, e.g. https://example.com/")
    raw = raw.strip()
    if any(ord(c) < 0x21 or ord(c) == 0x7F for c in raw):
        raise SaveError("That address contains characters that are not allowed.")
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError:
        raise SaveError("That is not a valid web address.") from None
    if parts.scheme not in ("http", "https"):
        raise SaveError("Only http:// and https:// addresses can be saved.")
    if parts.username is not None or parts.password is not None:
        raise SaveError("Addresses that contain a user name or password cannot be saved.")
    host = (parts.hostname or "").rstrip(".").lower()
    if not host:
        raise SaveError("That is not a valid web address.")
    try:
        host = host.encode("idna").decode("ascii") if not _looks_like_ip(host) else host
    except UnicodeError:
        raise SaveError("That is not a valid web address.") from None
    port = port or (443 if parts.scheme == "https" else 80)
    if port not in ALLOWED_PORTS:
        raise SaveError("Only addresses on the standard web ports (80 and 443) can be saved.")
    try:
        addresses = [host] if _looks_like_ip(host) else resolver(host, port)
    except OSError:
        raise SaveError(f"{host} could not be found.", 502) from None
    # ALL answers must be public: a name that also resolves somewhere private is refused outright.
    if not addresses or not all(_is_public(a) for a in addresses):
        raise SaveError("That address is on a private or local network and cannot be saved.")
    target = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
    default = 443 if parts.scheme == "https" else 80
    netloc = (f"[{host}]" if ":" in host else host) + ("" if port == default else f":{port}")
    return Resolved(f"{parts.scheme}://{netloc}{target}", parts.scheme, host, port, addresses[0], target)


def _looks_like_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False
    return True


@dataclass
class Got:
    status: int
    headers: list[tuple[str, str]]
    body: bytes  # as sent on the wire (still content-encoded, transfer-decoded)

    def header(self, name: str) -> str:
        for k, v in self.headers:
            if k.lower() == name:
                return v
        return ""

    def text(self) -> str:
        data = self.body
        enc = self.header("content-encoding").lower().strip()
        try:
            # Bounded: never inflate more than MAX_TEXT_BYTES, however small the body is.
            if enc in ("gzip", "x-gzip"):
                data = zlib.decompressobj(47).decompress(data, MAX_TEXT_BYTES)
            elif enc == "deflate":
                wbits = 15 if data.startswith(b"\x78") else -15
                data = zlib.decompressobj(wbits).decompress(data, MAX_TEXT_BYTES)
            elif enc and enc != "identity":
                return ""
        except zlib.error:
            return ""
        data = data[:MAX_TEXT_BYTES]
        m = re.search(r"charset=([\w-]+)", self.header("content-type"), re.I)
        try:
            return data.decode(m.group(1) if m else "utf-8", "replace")
        except LookupError:
            return data.decode("utf-8", "replace")


Fetcher = Callable[[Resolved, float], Got]


def http_fetch(target: Resolved, timeout: float) -> Got:
    """One GET to the already-checked address; the name travels only as Host and TLS SNI."""
    ip = f"[{target.ip}]" if ":" in target.ip else target.ip
    default = 443 if target.scheme == "https" else 80
    host_header = (f"[{target.host}]" if ":" in target.host else target.host) + (
        "" if target.port == default else f":{target.port}"
    )
    started = time.monotonic()
    with httpx.Client(follow_redirects=False, timeout=httpx.Timeout(timeout), trust_env=False) as client:
        request = client.build_request(
            "GET",
            f"{target.scheme}://{ip}:{target.port}{target.target}",
            headers={
                "Host": host_header,
                "User-Agent": USER_AGENT,
                "Accept": "*/*",
                "Accept-Encoding": "gzip",
            },
            extensions={"sni_hostname": target.host} if target.scheme == "https" else {},
        )
        response = client.send(request, stream=True)
        try:
            body = bytearray()
            for chunk in response.iter_raw():
                body += chunk
                if len(body) > MAX_OBJECT_BYTES:
                    raise SaveError("too large")
                if time.monotonic() - started > timeout:
                    raise httpx.ReadTimeout("response took too long")
            return Got(response.status_code, list(response.headers.multi_items()), bytes(body))
        finally:
            response.close()


class _Links(HTMLParser):
    """Collects what a page needs to display: stylesheets, scripts, images, icons, media posters."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.base: str | None = None
        self.found: list[str] = []
        self.css: list[str] = []  # <style> blocks and style="" attributes only, never scripts
        self.anchors: list[str] = []  # where the page links to (<a href>, <area href>)
        self.title = ""
        self._in_style = False
        self._in_title = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = {k: (v or "") for k, v in attrs}
        if a.get("style"):
            self.css.append(a["style"])
        if tag == "style":
            self._in_style = True
        if tag == "title" and not self.title:
            self._in_title = True
        if tag in ("a", "area") and a.get("href") and len(self.anchors) < MAX_ANCHORS:
            self.anchors.append(a["href"])
        if tag == "base" and a.get("href") and self.base is None:
            self.base = a["href"]
        elif tag == "link":
            rel = a.get("rel", "").lower()
            if a.get("href") and any(r in rel for r in ("stylesheet", "icon", "preload", "manifest")):
                self.found.append(a["href"])
        elif tag in ("script", "img", "source", "audio", "video", "embed", "iframe", "frame", "input"):
            if tag == "input" and a.get("type", "").lower() != "image":
                return
            if a.get("src"):
                self.found.append(a["src"])
            if a.get("poster"):
                self.found.append(a["poster"])
            for part in a.get("srcset", "").split(","):
                first = part.strip().split(" ", 1)[0]
                if first:
                    self.found.append(first)
        elif tag in ("body", "table", "td", "th") and a.get("background"):
            self.found.append(a["background"])

    def handle_endtag(self, tag: str) -> None:
        if tag == "style":
            self._in_style = False
        if tag == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_style:
            self.css.append(data)
        if self._in_title and len(self.title) < MAX_TITLE:
            self.title += data


_CSS_URL = re.compile(r"""url\(\s*['"]?([^'")\s]+)['"]?\s*\)|@import\s+['"]([^'"]+)['"]""", re.I)


@dataclass
class Page:
    """What one HTML page names: the files it needs to display, where it links to, its title."""

    resources: list[str]
    outlinks: list[str]
    title: str


def read_page(html: str, base_url: str) -> Page:
    parser = _Links()
    try:
        parser.feed(html)
    except Exception:  # noqa: BLE001 — a malformed page still yields what was parsed so far
        pass
    base = urljoin(base_url, parser.base) if parser.base else base_url
    styles = "\n".join(parser.css)
    found = parser.found + [m.group(1) or m.group(2) for m in _CSS_URL.finditer(styles)]
    title = " ".join(parser.title.split())[:MAX_TITLE]
    return Page(_absolute(found, base), _absolute(parser.anchors, base), title)


def page_links(html: str, base_url: str) -> list[str]:
    return read_page(html, base_url).resources


def css_links(css: str, base_url: str) -> list[str]:
    return _absolute([m.group(1) or m.group(2) for m in _CSS_URL.finditer(css)], base_url)


def _absolute(refs: list[str], base: str) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for ref in refs:
        ref = ref.strip()
        if not ref or ref.startswith(("data:", "javascript:", "about:", "blob:", "mailto:", "#")):
            continue
        try:
            url = urljoin(base, ref).split("#", 1)[0]
        except ValueError:
            continue
        if url.startswith(("http://", "https://")) and url not in seen and len(url) <= MAX_URL_LEN:
            seen.add(url)
            out.append(url)
    return out


@dataclass
class SaveResult:
    url: str
    timestamp: str  # 14-digit, of the address that was asked for
    status: int
    final_url: str
    resources: int = 0
    failed: int = 0
    bytes: int = 0
    notes: list[str] = field(default_factory=list)
    title: str = ""
    outlinks: list[str] = field(default_factory=list)  # where the page links to (never fetched here)


_DROP = {"transfer-encoding", "content-length", "connection", "keep-alive"}
_REASON = {200: "OK", 301: "Moved Permanently", 302: "Found", 304: "Not Modified", 404: "Not Found"}


def _write(writer: WARCWriter, url: str, got: Got, when: _dt.datetime) -> None:
    headers = [(k, v) for k, v in got.headers if k.lower() not in _DROP]
    headers.append(("Content-Length", str(len(got.body))))
    http = StatusAndHeaders(
        f"{got.status} {_REASON.get(got.status, 'Status')}", headers, protocol="HTTP/1.1"
    )
    record = writer.create_warc_record(
        url,
        "response",
        payload=io.BytesIO(got.body),
        http_headers=http,
        warc_headers_dict={"WARC-Date": when.strftime("%Y-%m-%dT%H:%M:%SZ")},
    )
    writer.write_record(record)


def capture(
    raw_url: str,
    out,
    *,
    save_errors: bool = True,
    fetch: Fetcher = http_fetch,
    resolver: Resolver = _system_resolver,
    now: Callable[[], _dt.datetime] = lambda: _dt.datetime.now(_dt.UTC),
    clock: Callable[[], float] = time.monotonic,
    excluded: Callable[[str], bool] = lambda _url: False,
    page_allowed: Callable[[str], bool] = lambda _url: True,
) -> SaveResult:
    """Fetch the page and its display resources into the WARC stream ``out``."""
    writer = WARCWriter(out, gzip=True)
    deadline = clock() + MAX_SECONDS
    total = 0

    def get(url: str) -> tuple[Resolved, Got]:
        nonlocal total
        left = deadline - clock()
        if left <= 0:
            raise SaveError("The save ran out of time.", 504)
        # Every address — the page, each redirect hop, each file the page uses — is checked
        # against the archive's exclusions before anything is requested.
        if excluded(url):
            raise SaveError(EXCLUDED, 451)
        target = resolve_public(url, resolver)
        got = fetch(target, min(REQUEST_SECONDS, left))
        total += len(got.body)
        if total > MAX_TOTAL_BYTES:
            raise SaveError("The page is too large to save here.", 413)
        return target, got

    # The page itself, hop by hop: every redirect is checked, fetched and recorded.
    first_stamp: str | None = None
    url = raw_url
    target: Resolved | None = None
    got: Got | None = None
    for _hop in range(MAX_REDIRECTS + 1):
        try:
            target, got = get(url)
        except (httpx.HTTPError, OSError) as exc:
            raise SaveError(f"The page could not be fetched ({type(exc).__name__}).", 502) from None
        when = now()
        if first_stamp is None:
            first_stamp = when.strftime("%Y%m%d%H%M%S")
            asked = target.url
            if got.status >= 400 and not save_errors:
                raise SaveError(f"The page answered HTTP {got.status}; it was not saved.", 502)
        _write(writer, target.url, got, when)
        location = got.header("location")
        if got.status in (301, 302, 303, 307, 308) and location:
            url = urljoin(target.url, location)
            # A listed page that redirects off the allow list does not get the other page saved.
            if not page_allowed(url):
                raise SaveError(NOT_ON_LIST, 403)
            continue
        break
    else:
        raise SaveError("The page redirects too many times.", 502)
    assert target is not None and got is not None and first_stamp is not None  # noqa: S101
    # The page an address redirects to is the page being saved: an error there counts the same.
    if got.status >= 400 and not save_errors:
        raise SaveError(f"The page answered HTTP {got.status}; it was not saved.", 502)

    result = SaveResult(asked, first_stamp, got.status, target.url, bytes=total)

    queue: list[str] = []
    if "html" in got.header("content-type").lower():
        page = read_page(got.text(), target.url)
        queue = page.resources
        result.title = page.title
        result.outlinks = [u for u in page.outlinks if u not in (asked, target.url)]
    done: set[str] = {asked, target.url}
    while queue and result.resources + result.failed < MAX_RESOURCES:
        link = queue.pop(0)
        if link in done:
            continue
        done.add(link)
        if clock() >= deadline:
            result.notes.append("Stopped early: the time allowed for one save ran out.")
            break
        try:
            sub, res = get(link)
            hops = 0
            while res.status in (301, 302, 303, 307, 308) and res.header("location") and hops < 3:
                _write(writer, sub.url, res, now())
                nxt = urljoin(sub.url, res.header("location"))
                if nxt in done:
                    break
                done.add(nxt)
                sub, res = get(nxt)
                hops += 1
            _write(writer, sub.url, res, now())
            result.resources += 1
            if "text/css" in res.header("content-type").lower():
                queue.extend(u for u in css_links(res.text(), sub.url) if u not in done)
        except SaveError as exc:
            if exc.status in (413, 504):
                result.notes.append(str(exc))
                break
            result.failed += 1
        except (httpx.HTTPError, OSError):
            result.failed += 1
    if queue:
        result.notes.append("Some files the page uses were left out (limit per save reached).")
    result.bytes = total
    return result


@dataclass
class Picture:
    """A screenshot as the browser service returned it (see ``shot.py``), already checked."""

    png: bytes
    width: int
    height: int
    final_url: str  # where the browser ended up
    visited: list[str]  # every address the page itself went through on the way
    # every other address the browser asked for while showing the page (frames, images, ...)
    requested: list[str] = field(default_factory=list)


class Halt(Exception):  # noqa: N818 — reads as what it is
    """Raised by ``before_publish`` to drop a fetched page without publishing it."""


def save_page(
    session: Session,
    raw_url: str,
    *,
    save_errors: bool = True,
    wait_slot: float = 0.0,
    warc_name: str | None = None,
    picture: Callable[[str], Picture | None] | None = None,
    before_publish: Callable[[], None] | None = None,
    **kw,
) -> dict:
    """Capture ``raw_url`` into the WARC store and publish it. Returns what the web app shows.

    ``wait_slot``: seconds to wait for a free place when other pages are being saved (a job
    waits; a single request is told to try again). ``warc_name``: the file name to publish under,
    chosen by the caller so it can tell after a restart whether this page was published.
    ``picture``: asked for a screenshot once the page is fetched; what it returns is stored in the
    same file. ``before_publish``: called when everything is fetched and nothing is published yet;
    raising :class:`Halt` there leaves no trace.
    """
    if not settings.warc_store_dir:
        raise SaveError("This archive has no place to store captures.", 503)
    if not (_slots.acquire(timeout=wait_slot) if wait_slot > 0 else _slots.acquire(blocking=False)):
        raise SaveError("Other pages are being saved right now. Try again in a moment.", 429)
    partial: Path | None = None
    try:
        # refuse before any file exists
        normalised = resolve_public(raw_url, kw.get("resolver", _system_resolver)).url
        rules = Rules(session)
        if rules.covers(raw_url):
            raise SaveError(EXCLUDED if rules.hidden(raw_url) else NOT_SAVED, 451)
        # The allow list is about which PAGES may be saved; the files a listed page uses
        # (images, styles from other hosts) come with it, so only this address is checked.
        if not (rules.allowed(raw_url) or rules.allowed(normalised)):
            raise SaveError(NOT_ON_LIST, 403)
        kw.setdefault("excluded", rules.covers)
        kw.setdefault("page_allowed", rules.allowed)
        check_pace(normalised)
        store = Path(settings.warc_store_dir)
        store.mkdir(parents=True, exist_ok=True)
        if _free_bytes(store) < settings.backfill_min_free_bytes:
            raise SaveError("The archive's disk is nearly full.", 507)
        final = store / (Path(warc_name).name if warc_name else new_warc_name(raw_url))
        partial = final.with_name(final.name + ".saving")
        shot: tuple[Picture, int, int] | None = None
        shot_note: str | None = None
        with open(partial, "wb") as fh:
            result = capture(raw_url, fh, save_errors=save_errors, **kw)
            if picture is not None:
                shot, shot_note = _add_picture(fh, result, picture, rules)
        if before_publish is not None:
            before_publish()
        partial.rename(final)
        partial = None
        ingest_stored(
            session, final, collection_slug=COLLECTION, visibility="public", source="native",
            remove_local=True, skip_prefixes=(PICTURE_PREFIX,),
        )
        if shot is not None:
            _record_picture(session, result, final.name, *shot)
        if shot_note:
            result.notes.append(shot_note)
        return {
            "url": result.url,
            "timestamp": result.timestamp,
            "status": result.status,
            "final_url": result.final_url,
            "resources": result.resources,
            "failed": result.failed,
            "bytes": result.bytes,
            "notes": result.notes,
            "title": result.title,
            "warc": final.name,
            "screenshot": shot is not None,
            "outlinks": result.outlinks,
        }
    finally:
        _slots.release()
        if partial is not None:
            partial.unlink(missing_ok=True)


def new_warc_name(raw_url: str) -> str:
    """A file name for one save. Microseconds: a stored file is never overwritten."""
    stamp = _dt.datetime.now(_dt.UTC).strftime("%Y%m%d%H%M%S%f")
    host = re.sub(r"[^a-z0-9.-]+", "_", (urlsplit(raw_url.strip()).hostname or "page").lower())[:80]
    return f"save-{host}-{stamp}.warc.gz"


PICTURE_PREFIX = "urn:view:"
NO_PICTURE = "The screenshot could not be taken."


def _add_picture(
    fh, result: SaveResult, picture: Callable[[str], Picture | None], rules: Rules
) -> tuple[tuple[Picture, int, int] | None, str | None]:
    """Ask for the screenshot and append it to the open WARC as a ``resource`` record. Returns
    ``((picture, offset, length), None)``, or ``(None, why not)``. Never fails the save."""
    # The browser loads the page a second time: that visit counts against the site's budget too.
    # A page that redirects to another site is, for the browser, a visit to that site as well.
    hosts = list(dict.fromkeys(_pace_key(u)[0] for u in (result.url, result.final_url)))
    if not all([charge_host(f"http://{h}/") for h in hosts]):
        return None, "No screenshot was taken: this site has been visited a lot in the last few minutes."
    try:
        pic = picture(result.url)
    except Exception:  # noqa: BLE001 — a picture is an extra; the page itself is saved
        pic = None
    if pic is None:
        return None, NO_PICTURE
    # The picture shows wherever the browser ended up. If any address the page went through on
    # the way may not be saved here, neither may a picture of it.
    for url in [pic.final_url, *pic.visited]:
        if rules.covers(url) or not rules.allowed(url):
            return None, "No screenshot was kept: the page led to an address that is not saved here."
    # ... and neither may a picture that shows such an address inside the page (a frame, an
    # image). The saved page itself leaves those files out; the picture is left out whole.
    if any(rules.covers(url) for url in pic.requested):
        return None, "No screenshot was kept: the page shows something that is not saved here."
    when = _dt.datetime.strptime(result.timestamp, "%Y%m%d%H%M%S")
    fh.flush()
    offset = fh.tell()
    writer = WARCWriter(fh, gzip=True)
    record = writer.create_warc_record(
        PICTURE_PREFIX + result.url,
        "resource",
        payload=io.BytesIO(pic.png),
        warc_content_type="image/png",
        warc_headers_dict={"WARC-Date": when.strftime("%Y-%m-%dT%H:%M:%SZ")},
    )
    writer.write_record(record)
    fh.flush()
    return (pic, offset, fh.tell() - offset), None


def _record_picture(
    session: Session, result: SaveResult, storage_key: str, pic: Picture, offset: int, length: int
) -> None:
    """Say where the screenshot is. A record-keeping problem here never undoes the save."""
    from surt import surt

    from .ids import new_ulid
    from .models import Screenshot

    try:
        session.rollback()
        session.add(
            Screenshot(
                id=new_ulid(), urlkey=surt(result.url), url=result.url, timestamp=result.timestamp,
                final_url=pic.final_url[:MAX_URL_LEN], storage_key=storage_key, warc_offset=offset,
                warc_record_length=length, width=pic.width, height=pic.height, bytes=len(pic.png),
            )
        )
        session.commit()
    except Exception:  # noqa: BLE001
        session.rollback()


def _free_bytes(path: Path) -> int:
    import shutil

    return shutil.disk_usage(path).free
