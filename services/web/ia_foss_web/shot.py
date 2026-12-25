"""Screenshots: the engine's side of the optional browser service.

The browser does not run here. It runs in its own container (``services/shot``) that can reach
nothing but the gate (``shotgate.py``), and the gate lets it out to public web addresses only.
This module asks the gate for a picture of one address and checks what comes back before it is
stored: the picture is treated as untrusted, like everything else that arrives from the web.

Not configured (``IA_SHOT_URL`` / ``IA_SHOT_TOKEN`` unset) or not answering = no screenshots; the
web app then does not offer the option.
"""

from __future__ import annotations

import base64
import binascii
import struct
import threading
import time
import zlib

import httpx

from .config import settings
from .savepage import MAX_URL_LEN, Picture

# What a picture may be. The service is asked for exactly this width and at most this height.
WIDTH = 1280
MAX_HEIGHT = 4000
MAX_PNG_BYTES = 8 * 1024 * 1024
SHOT_SECONDS = 45.0  # the service itself gives up sooner; this is the engine's own limit
HEALTH_SECONDS = 30.0  # how long one answer to "is it there?" is believed
MIN_TOKEN = 16
MAX_VISITED = 50  # addresses the page itself may go through; the browser gives up beyond that
MAX_REQUESTED = 2000  # other addresses a page may ask for; likewise

_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
# The parts of a PNG that make the picture. Everything else (text, time, profiles, private
# chunks) is dropped: nothing a page could smuggle into a comment is kept or served.
_KEPT_CHUNKS = (b"IHDR", b"PLTE", b"IDAT", b"IEND", b"tRNS")

_one_at_a_time = threading.Lock()
_health_lock = threading.Lock()
_health: tuple[float, dict | None] = (0.0, None)


def configured() -> bool:
    return bool(settings.shot_url) and len(settings.shot_token or "") >= MIN_TOKEN


def _headers() -> dict[str, str]:
    return {"authorization": f"Bearer {settings.shot_token}"}


def status(now: float | None = None) -> dict | None:
    """What the service says about itself (``{"ok": true, "blocker": bool}``), or None when it is
    not configured or not answering. Asked at most every ``HEALTH_SECONDS``."""
    global _health
    if not configured():
        return None
    now = time.monotonic() if now is None else now
    with _health_lock:
        at, known = _health
        if at and now - at < HEALTH_SECONDS:
            return known
        try:
            with httpx.Client(timeout=4.0, trust_env=False) as client:
                res = client.get(f"{settings.shot_url.rstrip('/')}/healthz", headers=_headers())
            body = res.json() if res.status_code == 200 else None
            known = body if isinstance(body, dict) and body.get("ok") is True else None
        except (httpx.HTTPError, ValueError):
            known = None
        _health = (now, known)
        return known


def forget_status() -> None:
    global _health
    with _health_lock:
        _health = (0.0, None)


class BadPicture(ValueError):
    """What came back is not a picture this archive will keep."""


def clean_png(data: bytes, *, width: int = WIDTH, max_height: int = MAX_HEIGHT) -> tuple[bytes, int, int]:
    """Check that ``data`` is one well-formed PNG of the expected size and return it with only
    the chunks that make the picture: ``(png, width, height)``. Raises :class:`BadPicture`.

    Every chunk's length and checksum is verified and nothing may follow the end of the picture,
    so what is stored and later served as ``image/png`` is a picture and nothing else. The pixel
    data is not unpacked here; its size when a viewer unpacks it is bounded by the dimensions.
    """
    if len(data) > MAX_PNG_BYTES or not data.startswith(_PNG_MAGIC):
        raise BadPicture("not a PNG of an acceptable size")
    out = bytearray(_PNG_MAGIC)
    pos = len(_PNG_MAGIC)
    seen: list[bytes] = []
    w = h = 0
    while True:
        if pos + 12 > len(data):
            raise BadPicture("cut short")
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        kind = data[pos + 4 : pos + 8]
        end = pos + 12 + length
        if end > len(data):
            raise BadPicture("cut short")
        body = data[pos + 8 : pos + 8 + length]
        (crc,) = struct.unpack(">I", data[end - 4 : end])
        if zlib.crc32(kind + body) & 0xFFFFFFFF != crc:
            raise BadPicture("damaged")
        if not seen and kind != b"IHDR":
            raise BadPicture("no header")
        if kind == b"IHDR":
            if seen or length != 13:
                raise BadPicture("bad header")
            w, h, depth, colour, compression, filtering, interlace = struct.unpack(">IIBBBBB", body)
            if w != width or not 1 <= h <= max_height:
                raise BadPicture("unexpected size")
            if depth != 8 or colour not in (2, 6) or compression or filtering or interlace:
                raise BadPicture("unexpected kind of PNG")
        if kind in _KEPT_CHUNKS:
            out += data[pos:end]
        seen.append(kind)
        pos = end
        if kind == b"IEND":
            break
    if pos != len(data) or b"IDAT" not in seen:
        raise BadPicture("not exactly one picture")
    return bytes(out), w, h


def take(url: str, *, block_ads: bool = True) -> Picture | None:
    """A picture of ``url`` as a browser shows it, or None when none could be had. One at a time:
    the service has one browser, and a second request would only wait in its queue."""
    if not configured() or len(url) > MAX_URL_LEN:
        return None
    if not _one_at_a_time.acquire(timeout=SHOT_SECONDS):
        return None
    try:
        with httpx.Client(timeout=SHOT_SECONDS, trust_env=False) as client:
            with client.stream(
                "POST",
                f"{settings.shot_url.rstrip('/')}/shot",
                headers=_headers(),
                json={"url": url, "block_ads": bool(block_ads), "width": WIDTH, "max_height": MAX_HEIGHT},
            ) as res:
                if res.status_code != 200:
                    return None
                raw = bytearray()
                # base64 is a third larger than the picture; a little room for the rest
                for chunk in res.iter_bytes():
                    raw += chunk
                    if len(raw) > MAX_PNG_BYTES * 4 // 3 + 64 * 1024:
                        return None
        import json

        body = json.loads(raw)
        if not isinstance(body, dict) or body.get("ok") is not True:
            return None
        png, w, h = clean_png(base64.b64decode(body.get("png") or "", validate=True))
        final = body.get("final_url")
        visited = body.get("visited") or []
        if not isinstance(final, str) or not final.startswith(("http://", "https://")):
            return None
        requested = body.get("requested") or []
        for urls in (visited, requested):
            if not isinstance(urls, list) or not all(isinstance(v, str) for v in urls):
                return None
        # Both lists must be whole: a picture is only kept when every address on them may be
        # (savepage._add_picture), so a list that was cut short is no list at all.
        if len(visited) > MAX_VISITED or len(requested) > MAX_REQUESTED:
            return None
        if any(len(v) > MAX_URL_LEN for v in visited):
            return None
        return Picture(png, w, h, final[:MAX_URL_LEN], visited, [v[:MAX_URL_LEN] for v in requested])
    except (httpx.HTTPError, ValueError, binascii.Error):
        forget_status()  # ask again before offering it to the next person
        return None
    finally:
        _one_at_a_time.release()
