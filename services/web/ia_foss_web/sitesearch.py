"""Wayback keyword ("site") search — which archived HOSTS match a word.

Backs ``GET /web/site-search?q=<word>``: archive.org's Wayback Machine treats a query that is not a
URL (``channel42``) as a search and lists matching sites with their capture counts and year range.
Here the match is on the HOST NAME only (a substring of any label) — there is no full-text or
page-title index, and results carry no screenshot.

Authorization mirrors the anonymous CDX exactly (D16′): only ``published`` + ``visibility='public'``
captures count, and every exclusion is applied BEFORE aggregation, so a private or excluded capture
can neither surface its host nor inflate a count.
"""

from __future__ import annotations

import re

from sqlalchemy import case, func
from sqlalchemy.orm import Session

from .cdx import _exclusion_conditions, _surt_target
from .models import Capture, Collection

# A keyword is one host-label-ish token. Anything else (dots, slashes, wildcards) is a URL query and
# belongs to the CDX. The strict alphabet also means the value is LIKE-safe apart from nothing: no
# ``%``/``_``/backslash can get through.
_KEYWORD_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,62}$")

MAX_RESULTS = 50


def normalize_keyword(raw: str | None) -> str | None:
    """Lower-cased keyword, or ``None`` when ``raw`` is not a plain keyword."""
    if not raw:
        return None
    q = raw.strip().lower()
    return q if _KEYWORD_RE.match(q) else None


def _host_from_surt(host_surt: str) -> str:
    """``com,channel42,www:8080`` → ``www.channel42.com:8080``."""
    labels, _, port = host_surt.partition(":")
    host = ".".join(reversed(labels.split(",")))
    return f"{host}:{port}" if port else host


def run_site_search(session: Session, raw_q: str | None, limit: int = MAX_RESULTS) -> list[dict]:
    q = normalize_keyword(raw_q)
    if q is None:
        return []

    # urlkey is SURT: ``<reversed,host[:port]>)/<path>`` — the part before ``)`` is the host.
    host_surt = func.split_part(Capture.urlkey, ")", 1)
    mime = func.lower(func.coalesce(Capture.mime, ""))

    def tally(cond):
        return func.sum(case((cond, 1), else_=0))

    query = (
        session.query(
            host_surt.label("h"),
            func.count().label("captures"),
            func.min(Capture.timestamp).label("first"),
            func.max(Capture.timestamp).label("last"),
            tally(mime.like("text/html%")).label("pages"),
            tally(mime.like("image/%")).label("images"),
            tally(mime.like("audio/%")).label("audio"),
            tally(mime.like("video/%")).label("video"),
        )
        # --- authorization + exclusions FIRST (D16′), exactly as the anonymous CDX ---
        .filter(Capture.published.is_(True))
        .filter(Capture.visibility == "public")
        .filter(host_surt.like(f"%{q}%"))
    )
    for cond in _exclusion_conditions(session):
        query = query.filter(cond)
    rows = query.group_by(host_surt).all()

    results = []
    for h, captures, first, last, pages, images, audio, video in rows:
        host = _host_from_surt(h)
        labels = host.split(":")[0].split(".")
        results.append(
            {
                "host": host,
                "captures": int(captures),
                "first": first,
                "last": last,
                "pages": int(pages or 0),
                "images": int(images or 0),
                "audio": int(audio or 0),
                "video": int(video or 0),
                # exact label hit ("channel42.com" for "channel42") ranks above a mere substring
                "_exact": q in labels,
            }
        )
    results.sort(key=lambda r: (not r["_exact"], -r["captures"], r["host"]))
    for r in results:
        del r["_exact"]
    return results[: max(1, min(limit, MAX_RESULTS))]


def run_collections_of(session: Session, url: str | None) -> list[dict]:
    """The PUBLIC collections holding captures of exactly ``url``, with each one's capture count and
    first/last timestamp. Same authorization as the anonymous CDX, plus the collection itself must
    be public — a private collection's name is never revealed, even for a public capture in it."""
    if not url or not url.strip() or len(url) > 2048:
        return []
    try:
        key = _surt_target(url.strip())
    except Exception:
        return []
    query = (
        session.query(
            Collection.slug,
            func.count().label("captures"),
            func.min(Capture.timestamp),
            func.max(Capture.timestamp),
        )
        .join(Collection, Capture.web_collection_id == Collection.id)
        .filter(Capture.published.is_(True))
        .filter(Capture.visibility == "public")
        .filter(Collection.visibility == "public")
        .filter(Capture.urlkey == key)
    )
    for cond in _exclusion_conditions(session):
        query = query.filter(cond)
    rows = query.group_by(Collection.slug).all()
    out = [
        {"collection": slug, "captures": int(n), "first": first, "last": last}
        for slug, n, first, last in rows
    ]
    out.sort(key=lambda r: (-r["captures"], r["collection"]))
    return out
