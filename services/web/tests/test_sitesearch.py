"""Wayback keyword ("site") search — ``sitesearch.run_site_search`` + ``GET /web/site-search``.

DB-backed against the ingested synthetic fixture (one host, ``example-archive.test``, 7 public
captures). Covers keyword normalisation, the host aggregate, and that authorization is applied
BEFORE aggregation (a private capture neither counts nor surfaces its host).
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from ia_foss_web.app import app
from ia_foss_web.models import Capture, Collection
from ia_foss_web.sitesearch import (
    _host_from_surt,
    normalize_keyword,
    run_collections_of,
    run_site_search,
)


@pytest.mark.parametrize(
    ("raw", "want"),
    [
        ("Channel42", "channel42"),
        ("  archive ", "archive"),
        ("a-b", "a-b"),
        ("x", None),  # too short
        ("example.com", None),  # a URL, not a keyword
        ("a/b", None),
        ("50%", None),
        ("under_score", None),
        ("", None),
        (None, None),
    ],
)
def test_normalize_keyword(raw, want) -> None:
    assert normalize_keyword(raw) == want


def test_host_from_surt() -> None:
    assert _host_from_surt("com,channel42") == "channel42.com"
    assert _host_from_surt("com,channel42,www:8080") == "www.channel42.com:8080"


def test_keyword_finds_the_host_with_counts(ingested, session) -> None:
    for q in ("archive", "EXAMPLE", "example-archive"):
        (hit,) = run_site_search(session, q)
        assert hit["host"] == "example-archive.test"
        assert hit["captures"] == 7
        assert len(hit["first"]) == 14 and hit["first"] <= hit["last"]
        assert hit["pages"] >= 1
    assert run_site_search(session, "nomatchword") == []
    assert run_site_search(session, "example.test") == []  # not a keyword


def test_private_captures_do_not_count_or_surface(ingested, session) -> None:
    caps = session.query(Capture).all()
    original = {c.capture_id: c.visibility for c in caps}
    try:
        caps[0].visibility = "private"
        session.commit()
        assert run_site_search(session, "archive")[0]["captures"] == 6
        for c in caps:
            c.visibility = "private"
        session.commit()
        assert run_site_search(session, "archive") == []
    finally:
        for c in caps:
            c.visibility = original[c.capture_id]
        session.commit()


def test_endpoint_shape(ingested) -> None:
    client = TestClient(app)
    body = client.get("/web/site-search", params={"q": "Archive"}).json()
    assert body["query"] == "archive"
    assert body["results"][0]["host"] == "example-archive.test"
    empty = client.get("/web/site-search", params={"q": "not a keyword"}).json()
    assert empty == {"query": None, "results": []}
    assert client.get("/web/site-search").json() == {"query": None, "results": []}


def test_collections_of_lists_public_collections_only(ingested, session) -> None:
    url = "https://example-archive.test/page2.html"
    (hit,) = run_collections_of(session, url)
    assert hit["collection"] == "synthetic" and hit["captures"] >= 1
    assert hit["first"] <= hit["last"]
    assert run_collections_of(session, "https://example-archive.test/nope") == []
    assert run_collections_of(session, "") == []

    coll = session.query(Collection).filter_by(slug="synthetic").one()
    coll.visibility = "private"
    session.commit()
    try:
        assert run_collections_of(session, url) == []
    finally:
        coll.visibility = "public"
        session.commit()
    client = TestClient(app)
    body = client.get("/web/collections-of", params={"url": url}).json()
    assert body["results"][0]["collection"] == "synthetic"
