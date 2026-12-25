"""The screenshot gate: what a browser behind it can reach, and who may ask it for a picture."""
# ruff: noqa: E501
from __future__ import annotations

import asyncio
import base64
import json
import time

import pytest

from ia_foss_web import savepage, shotgate
from ia_foss_web.shotgate import Capture, Gate

TOKEN = "a-long-shared-secret-0123456789"


class World:
    """A gate, a pretend public site (``site.example``) and whatever else a test starts."""

    def __init__(self) -> None:
        self.site_hits: list[str] = []
        self.servers: list[asyncio.AbstractServer] = []
        self.site_body = b"hello from the site"

    async def start(self, **gate_kw) -> None:
        site = await asyncio.start_server(self._site, "127.0.0.1", 0)
        self.site_port = site.sockets[0].getsockname()[1]
        self.servers.append(site)

        def resolve(url: str) -> savepage.Resolved:
            real = savepage.resolve_public(url, lambda host, _port: ["93.184.216.34"] if host.endswith(".example") else ["10.0.0.7"])
            # the pretend public site lives on this machine, on a port of its own
            return savepage.Resolved(real.url, real.scheme, real.host, self.site_port, "127.0.0.1", real.target)

        self.gate = Gate(token=TOKEN, worker_url="http://127.0.0.1:1", proxy_addr="http://127.0.0.1:1", resolve=resolve, **gate_kw)
        proxy = await asyncio.start_server(self.gate.handle_proxy, "127.0.0.1", 0)
        control = await asyncio.start_server(self.gate.handle_control, "127.0.0.1", 0)
        self.proxy_port = proxy.sockets[0].getsockname()[1]
        self.control_port = control.sockets[0].getsockname()[1]
        self.gate.proxy_addr = f"http://127.0.0.1:{self.proxy_port}"
        self.servers += [proxy, control]

    async def _site(self, reader, writer) -> None:
        head = await reader.readuntil(b"\r\n\r\n")
        self.site_hits.append(head.decode("latin-1"))
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s" % (len(self.site_body), self.site_body))
        await writer.drain()
        writer.close()

    def open(self, **kw) -> Capture:
        cap = Capture(name="n", password="p", deadline=time.monotonic() + 30, max_bytes=1 << 20, max_connections=50, **kw)
        self.gate.current = cap
        return cap

    async def ask(self, port: int, request: bytes, more: bytes = b"") -> bytes:
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        writer.write(request)
        await writer.drain()
        if more:
            head = await reader.readuntil(b"\r\n\r\n")
            writer.write(more)
            await writer.drain()
            rest = await asyncio.wait_for(reader.read(-1), 5)
            writer.close()
            return head + rest
        data = await asyncio.wait_for(reader.read(-1), 5)
        writer.close()
        return data

    async def stop(self) -> None:
        for s in self.servers:
            s.close()
            await s.wait_closed()


AUTH = b"Proxy-Authorization: Basic " + base64.b64encode(b"n:p") + b"\r\n"


def proxy_get(url: str, auth: bytes = AUTH) -> bytes:
    return b"GET " + url.encode() + b" HTTP/1.1\r\nHost: x\r\n" + auth + b"Cookie: keep=1\r\nProxy-Connection: keep-alive\r\n\r\n"


def status(answer: bytes) -> int:
    return int(answer.split(b" ", 2)[1]) if answer.startswith(b"HTTP/1.1 ") else 0


def in_world(test, **gate_kw):
    async def go():
        world = World()
        await world.start(**gate_kw)
        try:
            await test(world)
        finally:
            await world.stop()

    asyncio.run(go())


def test_the_gate_needs_a_real_secret() -> None:
    with pytest.raises(ValueError):
        Gate(token="short", worker_url="http://w", proxy_addr="http://p")


def test_the_way_out_is_shut_when_no_picture_is_being_taken() -> None:
    async def t(w: World) -> None:
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/"))) == 407
        assert status(await w.ask(w.proxy_port, b"CONNECT site.example:443 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n")) == 407
        assert w.site_hits == []

    in_world(t)


def test_only_the_capture_being_taken_may_use_it() -> None:
    async def t(w: World) -> None:
        w.open()
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/", b""))) == 407
        wrong = b"Proxy-Authorization: Basic " + base64.b64encode(b"n:nope") + b"\r\n"
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/", wrong))) == 407
        odd = b"Proxy-Authorization: Basic !!!\r\n"
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/", odd))) == 407
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/", "Proxy-Authorization: Basic é\r\n".encode()))) == 407
        assert w.site_hits == []
        # once the time for the capture is over, its name and password are worth nothing
        w.gate.current.deadline = time.monotonic() - 1
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/"))) == 407

    in_world(t)


def test_a_public_page_is_fetched_as_the_site_should_see_it() -> None:
    async def t(w: World) -> None:
        cap = w.open()
        answer = await w.ask(w.proxy_port, proxy_get("http://site.example/some/page?q=1"))
        assert status(answer) == 200 and answer.endswith(b"hello from the site")
        (seen,) = w.site_hits
        assert seen.startswith("GET /some/page?q=1 HTTP/1.1\r\n")
        assert "Host: site.example" in seen and "Cookie: keep=1" in seen
        assert "proxy-" not in seen.lower()  # the name and password never leave the gate
        assert cap.reached == {"site.example"} and cap.bytes > 0

    in_world(t)


@pytest.mark.parametrize(
    "request_bytes",
    [
        proxy_get("http://intranet.corp/"),
        proxy_get("http://127.0.0.1/"),
        proxy_get("http://localhost/"),
        proxy_get("http://169.254.169.254/latest/meta-data/"),
        proxy_get("http://[::1]/"),
        proxy_get("http://10.0.0.5/"),
        proxy_get("http://site.example:8080/"),
        proxy_get("https://site.example/"),  # https goes by CONNECT only
        proxy_get("ftp://site.example/"),
        proxy_get("/just/a/path"),
        b"CONNECT intranet.corp:443 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n",
        b"CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n",
        b"CONNECT site.example:22 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n",
        b"CONNECT site.example:5432 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n",
        b"CONNECT site.example HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n",
        b"CONNECT [::1]:443 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n",
    ],
)
def test_everything_that_is_not_the_public_web_is_refused(request_bytes) -> None:
    async def t(w: World) -> None:
        cap = w.open()
        assert status(await w.ask(w.proxy_port, request_bytes)) == 403
        assert w.site_hits == [] and cap.reached == set()

    in_world(t)


def test_a_tunnel_goes_to_the_checked_address_only() -> None:
    async def t(w: World) -> None:
        cap = w.open()
        answer = await w.ask(
            w.proxy_port, b"CONNECT site.example:443 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n",
            more=b"GET /through HTTP/1.1\r\nHost: site.example\r\n\r\n",
        )
        assert answer.startswith(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        assert answer.endswith(b"hello from the site")
        assert w.site_hits[0].startswith("GET /through ") and cap.reached == {"site.example"}

    in_world(t)


def test_this_archives_own_addresses_are_refused() -> None:
    async def t(w: World) -> None:
        w.open()
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/"))) == 403
        assert status(await w.ask(w.proxy_port, b"CONNECT SITE.example:443 HTTP/1.1\r\nHost: x\r\n" + AUTH + b"\r\n")) == 403
        assert status(await w.ask(w.proxy_port, proxy_get("http://other.example/"))) == 200
        # ... and by address, whatever name points there
        w.gate.deny_ips = {"127.0.0.1"}
        assert status(await w.ask(w.proxy_port, proxy_get("http://other.example/"))) == 403

    in_world(t, deny_hosts={"site.example"})


def test_one_capture_cannot_move_more_than_its_share() -> None:
    async def t(w: World) -> None:
        w.site_body = b"x" * 200_000
        cap = w.open()
        cap.max_bytes = 50_000
        answer = await w.ask(w.proxy_port, proxy_get("http://site.example/big"))
        assert len(answer) < 200_000  # cut off
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/again"))) == 407  # and spent

        cap = w.open()
        cap.max_connections = 2
        w.site_body = b"ok"
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/1"))) == 200
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/2"))) == 200
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/3"))) == 429

        cap = w.open()
        cap.max_per_host = 1  # and no one site more than its share
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/1"))) == 200
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/2"))) == 429
        assert status(await w.ask(w.proxy_port, proxy_get("http://other.example/1"))) == 200

    in_world(t)


def control(method: str, path: str, token: str | None = TOKEN, body: bytes = b"") -> bytes:
    auth = f"Authorization: Bearer {token}\r\n" if token is not None else ""
    return f"{method} {path} HTTP/1.1\r\nHost: gate\r\n{auth}Content-Length: {len(body)}\r\n\r\n".encode() + body


def body_of(answer: bytes) -> dict:
    return json.loads(answer.split(b"\r\n\r\n", 1)[1])


def test_the_control_side_answers_only_to_the_secret() -> None:
    async def t(w: World) -> None:
        shot = json.dumps({"url": "http://site.example/"}).encode()
        for token in (None, "", "wrong-secret-wrong-secret", TOKEN[:-1], TOKEN + "x", "é" * 20):
            assert status(await w.ask(w.control_port, control("GET", "/healthz", token))) == 401
            assert status(await w.ask(w.control_port, control("POST", "/shot", token, shot))) == 401
        assert w.gate.current is None and w.site_hits == []
        ok = await w.ask(w.control_port, control("GET", "/healthz"))
        assert status(ok) == 200 and body_of(ok) == {"ok": False, "blocker": False}  # no browser here
        assert status(await w.ask(w.control_port, control("GET", "/nothing"))) == 404
        assert status(await w.ask(w.control_port, control("POST", "/shot", body=b"x" * (shotgate.MAX_BODY + 1)))) == 413
        # the browser's side of the gate is not a way in to the control side
        assert status(await w.ask(w.proxy_port, control("GET", "/healthz"))) == 407

    in_world(t)


def test_a_picture_is_refused_before_a_browser_is_started_for_an_inside_address() -> None:
    async def t(w: World) -> None:
        for url in ("http://intranet.corp/", "http://127.0.0.1/", "file:///etc/passwd", "http://site.example:8080/"):
            answer = await w.ask(w.control_port, control("POST", "/shot", body=json.dumps({"url": url}).encode()))
            assert status(answer) == 403 and body_of(answer) == {"ok": False, "error": "address not allowed"}
        assert status(await w.ask(w.control_port, control("POST", "/shot", body=b"not json"))) == 400
        assert status(await w.ask(w.control_port, control("POST", "/shot", body=b'{"url": 5}'))) == 400
        # no browser to ask: an error, and the way out is shut again afterwards
        answer = await w.ask(w.control_port, control("POST", "/shot", body=json.dumps({"url": "http://site.example/"}).encode()))
        assert status(answer) == 502 and w.gate.current is None

    in_world(t)


def test_a_picture_is_handed_on_only_if_the_page_stayed_where_it_may_be() -> None:
    """A pretend browser: it fetches through the gate with the name and password it was given,
    then says where it ended up."""

    async def t(w: World) -> None:
        ends = {"final_url": "http://site.example/", "visited": ["http://site.example/"]}
        seen_proxy: list[dict] = []

        async def browser(reader, writer) -> None:
            head = await reader.readuntil(b"\r\n\r\n")
            length = int([ln for ln in head.split(b"\r\n") if ln.lower().startswith(b"content-length")][0].split(b":")[1])
            ask = json.loads(await reader.readexactly(length))
            seen_proxy.append(ask["proxy"])
            auth = b"Proxy-Authorization: Basic " + base64.b64encode(f"{ask['proxy']['username']}:{ask['proxy']['password']}".encode()) + b"\r\n"
            fetched = await w.ask(w.proxy_port, proxy_get(ask["url"], auth))
            refused = await w.ask(w.proxy_port, proxy_get("http://intranet.corp/", auth))
            body = json.dumps({"ok": True, "png": "", "width": 1280, "height": 4, "got": [status(fetched), status(refused)], **ends}).encode()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s" % (len(body), body))
            await writer.drain()
            writer.close()

        worker = await asyncio.start_server(browser, "127.0.0.1", 0)
        w.servers.append(worker)
        w.gate.worker_url = f"http://127.0.0.1:{worker.sockets[0].getsockname()[1]}"
        shot = control("POST", "/shot", body=json.dumps({"url": "http://site.example/"}).encode())

        answer = await w.ask(w.control_port, shot)
        assert status(answer) == 200 and body_of(answer)["got"] == [200, 403]
        first = seen_proxy[0]
        assert first["server"] == w.gate.proxy_addr and len(first["password"]) >= 24
        # over: the same name and password open nothing any more
        old = b"Proxy-Authorization: Basic " + base64.b64encode(f"{first['username']}:{first['password']}".encode()) + b"\r\n"
        assert status(await w.ask(w.proxy_port, proxy_get("http://site.example/", old))) == 407

        # the page sent the browser on to an inside address (which the gate refused): no picture
        ends.update(final_url="http://intranet.corp/landed", visited=["http://site.example/", "http://intranet.corp/landed"])
        answer = await w.ask(w.control_port, shot)
        assert status(answer) == 403 and body_of(answer)["ok"] is False
        ends.update(final_url="http://site.example/", visited=["http://site.example/", "http://elsewhere.example/"])
        assert status(await w.ask(w.control_port, shot)) == 403  # went through somewhere it never reached
        assert seen_proxy[1]["password"] != first["password"]  # a new name and password every time

    in_world(t)
