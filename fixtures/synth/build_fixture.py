#!/usr/bin/env python3
"""Generate IA-FOSS's synthetic, self-authored web-archive fixture.

Everything here is original placeholder content (no third-party/copyrighted bytes),
so it is safe to ship in a public AGPL repo and gives tests a deterministic archive
exercising the cases that bite an importer/replayer:

  - 200 HTML (index + page2), CSS, and a tiny PNG
  - a 301 redirect (old.html -> index.html)
  - a 404 (missing.html) so replay can prove honest "not captured" vs "captured 404"
  - a revisit record: index.html re-fetched later with an identical payload digest
    (dedup by SHA-1 payload digest -> WARC `revisit`)

Run inside the container venv (has warcio via pywb):
    python fixtures/synth/build_fixture.py
Then index to CDXJ with cdxj-indexer (see fixtures/synth/README.md).

Deterministic: fixed timestamps + fixed bytes, so digests are stable across runs.
"""
from __future__ import annotations

import base64
import hashlib
import io
import struct
import zlib
from pathlib import Path

from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

HERE = Path(__file__).resolve().parent
WARC_PATH = HERE / "synthetic.warc.gz"

BASE = "https://example-archive.test"
T1 = "2026-01-02T03:04:05Z"  # first crawl
T2 = "2026-03-04T05:06:07Z"  # recrawl (produces the revisit)


def sha1_b32(data: bytes) -> str:
    """IA/CDX form: bare base32 of the SHA-1 digest."""
    return base64.b32encode(hashlib.sha1(data).digest()).decode("ascii")


def tiny_png() -> bytes:
    """A deterministic 2x2 opaque PNG, built by hand (no external assets)."""

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0)  # 2x2, 8-bit RGB
    raw = b""
    for _ in range(2):  # 2 rows: filter byte + 2 px * 3 bytes
        raw += b"\x00" + b"\x20\x60\xA0" * 2
    idat = zlib.compress(raw, 9)
    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


INDEX_HTML = (
    "<!doctype html><html><head><meta charset=utf-8>"
    "<title>Synthetic Archive Home</title>"
    '<link rel="stylesheet" href="/style.css"></head>'
    "<body><h1>Synthetic Archive</h1>"
    '<p>An original fixture for IA-FOSS tests. <a href="/page2.html">Page two</a>.</p>'
    '<img src="/image.png" alt="swatch" width=2 height=2></body></html>'
).encode()

PAGE2_HTML = (
    "<!doctype html><html><head><meta charset=utf-8><title>Page Two</title>"
    '<link rel="stylesheet" href="/style.css"></head>'
    '<body><h1>Page Two</h1><p>Back <a href="/">home</a>.</p></body></html>'
).encode()

STYLE_CSS = (
    "body{font-family:system-ui,sans-serif;margin:2rem;color:#111}"
    "h1{font-size:1.4rem}a{color:#06c}"
).encode()

IMAGE_PNG = tiny_png()


def write_response(writer: WARCWriter, uri: str, ts: str, payload: bytes, ctype: str, status: str = "200 OK"):
    http_headers = StatusAndHeaders(
        status,
        [("Content-Type", ctype), ("Content-Length", str(len(payload)))],
        protocol="HTTP/1.1",
    )
    rec = writer.create_warc_record(
        uri,
        "response",
        payload=io.BytesIO(payload),
        length=len(payload),
        http_headers=http_headers,
        warc_headers_dict={"WARC-Date": ts},
    )
    writer.write_record(rec)
    return rec


def write_redirect(writer: WARCWriter, uri: str, ts: str, location: str):
    body = b"<html><body>Moved.</body></html>"
    http_headers = StatusAndHeaders(
        "301 Moved Permanently",
        [("Location", location), ("Content-Type", "text/html"), ("Content-Length", str(len(body)))],
        protocol="HTTP/1.1",
    )
    rec = writer.create_warc_record(
        uri, "response", payload=io.BytesIO(body), length=len(body),
        http_headers=http_headers, warc_headers_dict={"WARC-Date": ts},
    )
    writer.write_record(rec)


def write_404(writer: WARCWriter, uri: str, ts: str):
    body = b"<html><body>Not found.</body></html>"
    http_headers = StatusAndHeaders(
        "404 Not Found",
        [("Content-Type", "text/html"), ("Content-Length", str(len(body)))],
        protocol="HTTP/1.1",
    )
    rec = writer.create_warc_record(
        uri, "response", payload=io.BytesIO(body), length=len(body),
        http_headers=http_headers, warc_headers_dict={"WARC-Date": ts},
    )
    writer.write_record(rec)


def main() -> None:
    with open(WARC_PATH, "wb") as out:
        writer = WARCWriter(out, gzip=True)
        # First crawl.
        write_response(writer, f"{BASE}/", T1, INDEX_HTML, "text/html")
        write_response(writer, f"{BASE}/page2.html", T1, PAGE2_HTML, "text/html")
        write_response(writer, f"{BASE}/style.css", T1, STYLE_CSS, "text/css")
        write_response(writer, f"{BASE}/image.png", T1, IMAGE_PNG, "image/png")
        write_redirect(writer, f"{BASE}/old.html", T1, f"{BASE}/")
        write_404(writer, f"{BASE}/missing.html", T1)
        # Recrawl: identical index payload -> a revisit record (dedup by SHA-1 digest).
        digest = "sha1:" + sha1_b32(INDEX_HTML)
        revisit = writer.create_revisit_record(
            f"{BASE}/", digest=digest, refers_to_uri=f"{BASE}/", refers_to_date=T1,
            warc_headers_dict={"WARC-Date": T2},
        )
        writer.write_record(revisit)

    print(f"wrote {WARC_PATH} ({WARC_PATH.stat().st_size} bytes)")
    print("payload digests (sha1 base32, CDX form):")
    for name, data in [
        ("/", INDEX_HTML), ("/page2.html", PAGE2_HTML),
        ("/style.css", STYLE_CSS), ("/image.png", IMAGE_PNG),
    ]:
        print(f"  {name:14} {sha1_b32(data)}")


if __name__ == "__main__":
    main()
