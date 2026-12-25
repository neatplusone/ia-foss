"""The screenshot gate: the only way out for the browser that takes screenshots.

Run as its own container from the engine image (``python -m ia_foss_web.shotgate``). It does two
separate things on two ports:

* **The way out** (``SHOT_PROXY_PORT``, default 9225). The browser's container sits on a network
  with no route anywhere; this HTTP proxy is the one thing it can reach. Every connection the
  browser asks for — the page, a redirect, an image, a script's request, a WebSocket — is put
  through the SAME check the page fetcher uses (:func:`savepage.resolve_public`): http/https
  only, ports 80 and 443 only, the name is resolved HERE and every address it resolves to must
  be a public one, and the connection is then made by the gate to that checked address. The
  browser never resolves a name and never opens a connection of its own, so a second DNS answer
  (rebinding) or a redirect to a private address ends here like any other refused address.
  The archive's own public names are refused too (``SHOT_DENY_HOSTS``).

  The proxy only works during a capture, and only for the browser of that capture: the gate
  makes a one-time name and password for each capture, gives them to the worker, and refuses
  every connection that does not carry them. When the capture ends, by itself or because its
  time or byte allowance is used up, every connection it opened is closed.

* **The control side** (``SHOT_CONTROL_PORT``, default 9224): ``GET /healthz`` and
  ``POST /shot``, for the engine. Nothing is read beyond the request head unless it carries the
  shared secret (``IA_SHOT_TOKEN``), which the browser's container is never given.

The gate holds no database credentials and no storage credentials, and the engine refuses
connections from the gate's network (``IA_FOSS_WEB_DENY_CLIENTS``): the gate is called, it does
not call.
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import os
import secrets
import sys
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit

import httpx

from . import savepage

log = logging.getLogger("ia_foss_web.shotgate")

HEAD_LIMIT = 16 * 1024
HEAD_SECONDS = 10.0
CONNECT_SECONDS = 10.0
IDLE_SECONDS = 20.0
MAX_BODY = 8 * 1024  # a /shot request
MAX_ANSWER = 12 * 1024 * 1024  # what the worker may send back (a picture, base64)
MIN_TOKEN = 16


def _env_int(name: str, default: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    return int(raw) if raw.isdigit() else default


@dataclass
class Capture:
    """One screenshot being taken: who may use the proxy, until when, and how much."""

    name: str
    password: str
    deadline: float
    max_bytes: int
    max_connections: int
    bytes: int = 0
    connections: int = 0
    writers: set = field(default_factory=set)
    # The names this capture was let through to: a picture is only handed on if the page it
    # shows is on one of them (see `Gate.shot`).
    reached: set = field(default_factory=set)
    per_host: dict = field(default_factory=dict)  # connections opened, by name
    max_per_host: int = 120

    def spent(self) -> bool:
        return time.monotonic() >= self.deadline or self.bytes > self.max_bytes


class Gate:
    def __init__(
        self,
        *,
        token: str,
        worker_url: str,
        proxy_addr: str,
        deny_hosts: set[str] | None = None,
        max_bytes: int = 60 * 1024 * 1024,
        max_connections: int = 300,
        max_per_host: int = 120,
        seconds: float = 35.0,
        resolve=savepage.resolve_public,
    ) -> None:
        if len(token) < MIN_TOKEN:
            raise ValueError(f"the shared secret must be at least {MIN_TOKEN} characters")
        self.token = token
        self.worker_url = worker_url.rstrip("/")
        self.proxy_addr = proxy_addr
        self.deny_hosts = {h.lower().rstrip(".") for h in (deny_hosts or set()) if h}
        self.deny_ips: set[str] = set()
        self.max_bytes = max_bytes
        self.max_connections = max_connections
        self.max_per_host = max_per_host
        self.seconds = seconds
        self.resolve = resolve
        self.current: Capture | None = None
        self._shot_lock = asyncio.Lock()

    # --- the way out ------------------------------------------------------------

    async def _checked(self, url: str) -> savepage.Resolved:
        """The fetcher's own check, plus: never the archive's own public addresses."""
        target = await asyncio.get_running_loop().run_in_executor(None, self.resolve, url)
        if target.host in self.deny_hosts or target.ip in self.deny_ips:
            raise savepage.SaveError("this archive's own address")
        return target

    async def refresh_deny(self) -> None:
        """Where the archive's own names point right now (asked again every few minutes)."""
        ips: set[str] = set()
        loop = asyncio.get_running_loop()
        for host in self.deny_hosts:
            try:
                infos = await loop.getaddrinfo(host, 443)
                ips.update(info[4][0] for info in infos)
            except OSError:
                pass
        self.deny_ips = ips

    def _authorised(self, headers: dict[str, str]) -> Capture | None:
        cap = self.current
        if cap is None or cap.spent():
            return None
        kind, _, value = headers.get("proxy-authorization", "").partition(" ")
        if kind.lower() != "basic":
            return None
        try:
            name, _, password = base64.b64decode(value, validate=True).decode("utf-8").partition(":")
        except (ValueError, UnicodeDecodeError):
            return None
        ok = _same(name, cap.name) & _same(password, cap.password)
        return cap if ok else None

    async def handle_proxy(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        upstream: asyncio.StreamWriter | None = None
        cap: Capture | None = None
        try:
            head = await _read_head(reader)
            if head is None:
                return
            method, target, headers, raw_lines = head
            cap = self._authorised(headers)
            if cap is None:
                await _answer(
                    writer, 407, "Proxy Authentication Required",
                    {"Proxy-Authenticate": 'Basic realm="capture"'},
                )
                return
            cap.connections += 1
            if cap.connections > cap.max_connections:
                await _answer(writer, 429, "Too Many Requests")
                return
            cap.writers.add(writer)
            try:
                if method == "CONNECT":
                    host, _, port = target.rpartition(":")
                    if port not in ("80", "443") or not host:
                        raise savepage.SaveError("port")
                    scheme = "https" if port == "443" else "http"
                    resolved = await self._checked(f"{scheme}://{host}/")
                    first = b""
                else:
                    if urlsplit(target).scheme != "http":
                        raise savepage.SaveError("scheme")
                    resolved = await self._checked(target)
                    first = _origin_head(method, resolved, raw_lines)
            except savepage.SaveError:
                # Names only, never whole addresses: enough to see what a page tried to reach.
                log.info("refused %s %s", method, target if method == "CONNECT" else urlsplit(target).netloc)
                await _answer(writer, 403, "Forbidden")
                return
            # One site is not to be asked for more than a page plausibly needs from it, however
            # many requests a script on the page would like to make.
            name = resolved.host.lower().rstrip(".")
            cap.per_host[name] = cap.per_host.get(name, 0) + 1
            if cap.per_host[name] > cap.max_per_host:
                await _answer(writer, 429, "Too Many Requests")
                return
            try:
                up_reader, upstream = await asyncio.wait_for(
                    asyncio.open_connection(resolved.ip, resolved.port), CONNECT_SECONDS
                )
            except (OSError, TimeoutError):
                await _answer(writer, 502, "Bad Gateway")
                return
            cap.writers.add(upstream)
            cap.reached.add(resolved.host.lower().rstrip("."))
            if method == "CONNECT":
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
            else:
                upstream.write(first)
                await upstream.drain()
            await asyncio.gather(
                _pipe(reader, upstream, cap), _pipe(up_reader, writer, cap), return_exceptions=True
            )
        except (OSError, TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            pass
        finally:
            for w in (upstream, writer):
                if w is not None:
                    if cap is not None:
                        cap.writers.discard(w)
                    _close(w)

    # --- the control side -------------------------------------------------------

    async def handle_control(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head = await _read_head(reader)
            if head is None:
                return
            method, target, headers, _raw = head
            kind, _, value = headers.get("authorization", "").partition(" ")
            if kind.lower() != "bearer" or not _same(value.strip(), self.token):
                await _answer(writer, 401, "Unauthorized")
                return
            path = urlsplit(target).path
            if method == "GET" and path == "/healthz":
                await _answer_json(writer, 200, await self.health())
            elif method == "POST" and path == "/shot":
                length = headers.get("content-length", "")
                if not length.isdigit() or int(length) > MAX_BODY:
                    await _answer(writer, 413, "Payload Too Large")
                    return
                body = await asyncio.wait_for(reader.readexactly(int(length)), HEAD_SECONDS)
                status, answer = await self.shot(body)
                await _answer_json(writer, status, answer)
            else:
                await _answer(writer, 404, "Not Found")
        except (OSError, TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            pass
        finally:
            _close(writer)

    async def health(self) -> dict:
        try:
            async with httpx.AsyncClient(timeout=3.0, trust_env=False) as client:
                res = await client.get(f"{self.worker_url}/healthz")
            body = res.json() if res.status_code == 200 else {}
        except (httpx.HTTPError, ValueError):
            body = {}
        ok = isinstance(body, dict) and body.get("ok") is True
        return {"ok": ok, "blocker": bool(ok and body.get("blocker"))}

    async def shot(self, raw: bytes) -> tuple[int, dict]:
        try:
            body = json.loads(raw)
            url = body["url"]
            if not isinstance(url, str):
                raise ValueError
        except (ValueError, KeyError, TypeError):
            return 400, {"ok": False, "error": "bad request"}
        try:
            await self._checked(url)  # refused here, before a browser is even started
        except savepage.SaveError:
            return 403, {"ok": False, "error": "address not allowed"}
        if self._shot_lock.locked():
            return 429, {"ok": False, "error": "busy"}
        async with self._shot_lock:
            cap = Capture(
                name=secrets.token_urlsafe(12), password=secrets.token_urlsafe(24),
                deadline=time.monotonic() + self.seconds, max_bytes=self.max_bytes,
                max_connections=self.max_connections, max_per_host=self.max_per_host,
            )
            self.current = cap
            try:
                ask = {
                    "url": url,
                    "block_ads": body.get("block_ads") is not False,
                    "width": body.get("width"),
                    "max_height": body.get("max_height"),
                    "proxy": {"server": self.proxy_addr, "username": cap.name, "password": cap.password},
                }
                async with httpx.AsyncClient(timeout=self.seconds + 5, trust_env=False) as client:
                    async with client.stream("POST", f"{self.worker_url}/shot", json=ask) as res:
                        data = bytearray()
                        async for chunk in res.aiter_bytes():
                            data += chunk
                            if len(data) > MAX_ANSWER:
                                return 502, {"ok": False, "error": "answer too large"}
                        answer = json.loads(bytes(data))
                        if not isinstance(answer, dict):
                            raise ValueError
                        if res.status_code != 200 or answer.get("ok") is not True:
                            return 502, {"ok": False, "error": str(answer.get("error") or "no picture")[:200]}
                        # A page that sent the browser on to an address the gate refused ends on
                        # the gate's own "Forbidden" answer: that is not a picture of anything.
                        if not _all_reached(cap, [answer.get("final_url"), *(answer.get("visited") or [])]):
                            return 403, {"ok": False, "error": "the page led somewhere not allowed"}
                        return 200, answer
            except (httpx.HTTPError, ValueError):
                return 502, {"ok": False, "error": "no answer from the browser"}
            finally:
                # The capture is over: the proxy stops working for it and lets go of everything.
                self.current = None
                for w in list(cap.writers):
                    _close(w)


def _all_reached(cap: Capture, urls: list) -> bool:
    """True when every address in `urls` is on a name this capture was really let through to."""
    for u in urls:
        try:
            host = (urlsplit(u).hostname or "") if isinstance(u, str) else ""
        except ValueError:
            return False
        if host.lower().rstrip(".") not in cap.reached:
            return False
    return True


def _same(a: str, b: str) -> bool:
    """Equal, compared in constant time (whatever bytes a client sent)."""
    return hmac.compare_digest(a.encode("utf-8", "replace"), b.encode("utf-8", "replace"))


async def _read_head(
    reader: asyncio.StreamReader,
) -> tuple[str, str, dict[str, str], list[bytes]] | None:
    """Request line + headers, bounded in size and time. None when it is not a request."""
    raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), HEAD_SECONDS)
    lines = raw[:-4].split(b"\r\n")
    try:
        method, target, version = lines[0].decode("latin-1").split(" ")
    except ValueError:
        return None
    if not version.startswith("HTTP/1.") or not method.isalpha():
        return None
    headers: dict[str, str] = {}
    for line in lines[1:]:
        name, sep, value = line.decode("latin-1").partition(":")
        if not sep or not name or name != name.strip():
            return None
        headers[name.lower()] = value.strip()
    return method.upper(), target, headers, lines[1:]


_HOP = (b"proxy-", b"connection:", b"keep-alive:", b"host:")


def _origin_head(method: str, target: savepage.Resolved, header_lines: list[bytes]) -> bytes:
    """The request as the site itself should get it: path only, our own Host, no proxy headers,
    one request per connection."""
    default = 443 if target.scheme == "https" else 80
    host = (f"[{target.host}]" if ":" in target.host else target.host) + (
        "" if target.port == default else f":{target.port}"
    )
    kept = [ln for ln in header_lines if not ln.lower().startswith(_HOP)]
    head = [f"{method} {target.target} HTTP/1.1".encode("latin-1"), f"Host: {host}".encode("latin-1")]
    return b"\r\n".join(head + kept + [b"Connection: close", b"", b""])


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter, cap: Capture) -> None:
    try:
        while not cap.spent():
            chunk = await asyncio.wait_for(reader.read(64 * 1024), IDLE_SECONDS)
            if not chunk:
                break
            cap.bytes += len(chunk)
            writer.write(chunk)
            await writer.drain()
    except (OSError, TimeoutError):
        pass
    finally:
        _close(writer)


def _close(writer: asyncio.StreamWriter) -> None:
    try:
        writer.close()
    except Exception:  # noqa: BLE001
        pass


async def _answer(
    writer: asyncio.StreamWriter, status: int, reason: str, headers: dict[str, str] | None = None,
    body: bytes = b"",
) -> None:
    lines = [f"HTTP/1.1 {status} {reason}", f"Content-Length: {len(body)}", "Connection: close"]
    lines += [f"{k}: {v}" for k, v in (headers or {}).items()]
    writer.write("\r\n".join(lines).encode("latin-1") + b"\r\n\r\n" + body)
    try:
        await writer.drain()
    except OSError:
        pass


async def _answer_json(writer: asyncio.StreamWriter, status: int, body: dict) -> None:
    await _answer(
        writer, status, "OK" if status == 200 else "Error",
        {"Content-Type": "application/json"}, json.dumps(body).encode("utf-8"),
    )


async def serve(gate: Gate, *, control: tuple[str, int], proxy: tuple[str, int]) -> None:
    servers = [
        await asyncio.start_server(gate.handle_control, control[0], control[1], limit=HEAD_LIMIT),
        await asyncio.start_server(gate.handle_proxy, proxy[0], proxy[1], limit=HEAD_LIMIT),
    ]

    async def keep_deny_fresh() -> None:
        while True:
            await gate.refresh_deny()
            await asyncio.sleep(300)

    refresher = asyncio.create_task(keep_deny_fresh())
    log.info("screenshot gate: control on %s:%s, way out on %s:%s", *control, *proxy)
    try:
        await asyncio.gather(*(s.serve_forever() for s in servers))
    finally:
        refresher.cancel()


def from_env() -> tuple[Gate, tuple[str, int], tuple[str, int]]:
    token = (os.environ.get("IA_SHOT_TOKEN") or "").strip()
    if len(token) < MIN_TOKEN:
        sys.exit(f"shot-gate: set IA_SHOT_TOKEN to a secret of at least {MIN_TOKEN} characters")
    deny = set()
    for raw in (os.environ.get("SHOT_DENY_HOSTS") or "").split(","):
        raw = raw.strip()
        if raw:
            deny.add((urlsplit(raw).hostname or raw) if "://" in raw else raw)
    proxy_port = _env_int("SHOT_PROXY_PORT", 9225)
    gate = Gate(
        token=token,
        worker_url=os.environ.get("SHOT_WORKER_URL") or "http://shot:9223",
        proxy_addr=os.environ.get("SHOT_PROXY_ADDR") or f"http://shot-gate:{proxy_port}",
        deny_hosts=deny,
        max_bytes=_env_int("SHOT_MAX_BYTES", 60 * 1024 * 1024),
        max_connections=_env_int("SHOT_MAX_CONNECTIONS", 300),
        max_per_host=_env_int("SHOT_MAX_PER_HOST", 120),
        seconds=float(_env_int("SHOT_SECONDS", 35)),
    )
    control = (os.environ.get("SHOT_CONTROL_BIND") or "0.0.0.0", _env_int("SHOT_CONTROL_PORT", 9224))  # noqa: S104
    proxy = (os.environ.get("SHOT_PROXY_BIND") or "0.0.0.0", proxy_port)  # noqa: S104
    return gate, control, proxy


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    async def run() -> None:
        gate, control, proxy = from_env()
        await serve(gate, control=control, proxy=proxy)

    asyncio.run(run())


if __name__ == "__main__":
    main()
