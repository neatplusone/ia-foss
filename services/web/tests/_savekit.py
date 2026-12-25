"""Shared by the Save Page Now job tests: a pretend web (no network) and a clean slate."""

from __future__ import annotations

import struct
import zlib

from ia_foss_web import savejobs, savepage
from ia_foss_web.models import (
    Capture,
    Exclusion,
    SavedPage,
    SaveJob,
    SaveLog,
    Screenshot,
    StorageObject,
)
from ia_foss_web.savepage import Got
from ia_foss_web.session import get_sessionmaker

PUBLIC = "93.184.216.34"


def html(body: str, title: str = "") -> Got:
    text = f"<html><head><title>{title}</title></head><body>{body}</body></html>"
    return Got(200, [("Content-Type", "text/html; charset=utf-8")], text.encode())


class Web:
    """Addresses ending in ``.example`` are public; everything else resolves to a private one."""

    def __init__(self) -> None:
        self.pages: dict[str, Got] = {}
        self.asked: list[str] = []
        self.before_fetch = None

    def dns(self, host: str, _port: int) -> list[str]:
        return [PUBLIC] if host.endswith(".example") else ["10.0.0.7"]

    def fetch(self, target, _timeout) -> Got:
        if self.before_fetch is not None:
            self.before_fetch(target.url)
        self.asked.append(target.url)
        return self.pages.get(target.url) or Got(404, [("Content-Type", "text/plain")], b"no such page")


def install(monkeypatch, tmp_path) -> Web:
    """Point the saver at a pretend web and a temporary store; jobs are run by hand."""
    from ia_foss_web.config import settings

    web = Web()
    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(settings, "warc_backend", "local", raising=False)
    monkeypatch.setattr(settings, "backfill_min_free_bytes", 0)
    monkeypatch.setattr(settings, "save_outlinks_delay", 0.0)
    monkeypatch.setattr(savejobs, "ensure_workers", lambda: None)
    real_resolve = savepage.resolve_public
    monkeypatch.setattr(savepage, "resolve_public", lambda raw, _resolver=None: real_resolve(raw, web.dns))
    real_capture = savepage.capture
    monkeypatch.setattr(
        savepage, "capture",
        lambda raw, out, **kw: real_capture(raw, out, **{**kw, "fetch": web.fetch, "resolver": web.dns}),
    )
    restart()
    return web


def restart() -> None:
    """What a new process starts with: no memory of pauses."""
    savepage._last_url.clear()
    savepage._host_times.clear()
    savejobs._host_last.clear()
    savejobs._busy.clear()


def run(job_id: str, steps: int = 60) -> dict:
    """Work one job until it has ended."""
    for _ in range(steps):
        savejobs._step(job_id)
        with get_sessionmaker()() as s:
            job = s.get(SaveJob, job_id)
            if job.status not in savejobs.ACTIVE:
                return savejobs.serialize(job)
    raise AssertionError("the job did not end")


def job_row(job_id: str) -> SaveJob:
    with get_sessionmaker()() as s:
        job = s.get(SaveJob, job_id)
        s.expunge(job)
        return job


def clean(session) -> None:
    """Remove what the save tests put in the shared test database."""
    session.rollback()
    for model in (SaveJob, SavedPage, Screenshot, SaveLog, Exclusion):
        session.query(model).delete()
    ids = [i for (i,) in session.query(StorageObject.id).filter(StorageObject.storage_key.like("save-%"))]
    if ids:
        session.query(Capture).filter(Capture.warc_segment_id.in_(ids)).delete(synchronize_session=False)
        session.query(StorageObject).filter(StorageObject.id.in_(ids)).delete(synchronize_session=False)
    session.commit()


def png_chunk(kind: bytes, body: bytes) -> bytes:
    crc = zlib.crc32(kind + body) & 0xFFFFFFFF
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", crc)


def png(
    width: int = 1280, height: int = 4, *, colour: int = 6, extra: bytes = b"", tail: bytes = b""
) -> bytes:
    """A small, well-formed PNG (``extra``: more chunks before the end; ``tail``: bytes after it)."""
    chunk = png_chunk
    channels = 4 if colour == 6 else 3
    rows = b"".join(b"\x00" + b"\x7f" * (width * channels) for _ in range(height))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, colour, 0, 0, 0))
        + extra
        + chunk(b"IDAT", zlib.compress(rows))
        + chunk(b"IEND", b"")
        + tail
    )
