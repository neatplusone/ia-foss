"""A page with what it shows, downloaded as one WACZ file (capture_export.py)."""
# ruff: noqa: E501
from __future__ import annotations

import gzip
import io
import json
import zipfile
import zlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from surt import surt
from test_wacz import read_back

import ia_foss_web.app as app_module
from ia_foss_web import capture_export
from ia_foss_web.app import app
from ia_foss_web.config import settings
from ia_foss_web.ids import new_ulid
from ia_foss_web.models import Exclusion

FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "synth"
T1 = "20260102030405"
T2 = "20260304050607"
SITE = "https://example-archive.test"

db = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)


@pytest.fixture
def client(monkeypatch, tmp_path) -> TestClient:
    monkeypatch.setattr(settings, "warc_store_dir", str(FIXTURE_DIR))
    monkeypatch.setattr(app_module, "_warc_store", None)
    # the package is prepared next to the store: keep the fixture folder clean
    monkeypatch.setattr(capture_export, "_work_dir", lambda: tmp_path)
    return TestClient(app)


def _get(client, ts: str, path: str = "/"):
    return client.get(f"/web/{ts}wacz_/example-archive.test{path}")


def _saved(resp, tmp_path) -> dict:
    f = tmp_path / "got.wacz"
    f.write_bytes(resp.content)
    return read_back(f)


@db
def test_the_page_comes_with_what_it_shows(ingested, client, tmp_path) -> None:
    resp = _get(client, T1)
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"] == "application/wacz"
    assert resp.headers["content-disposition"] == f'attachment; filename="example-archive.test-{T1}.wacz"'
    assert resp.headers["x-content-type-options"] == "nosniff"
    got = _saved(resp, tmp_path)
    assert set(got["records"]) == {f"{SITE}/", f"{SITE}/style.css", f"{SITE}/image.png"}  # not the linked page2
    assert got["package"]["mainPageUrl"] == f"{SITE}/"
    assert got["package"]["mainPageDate"] == "2026-01-02T03:04:05Z"
    assert got["package"]["ia_foss"] == {"missing": []}
    assert [p["url"] for p in got["pages"]] == [f"{SITE}/"]
    assert resp.headers["x-archive-missing"] == "0"


@db
def test_a_repeat_comes_with_the_record_holding_its_bytes(ingested, client, tmp_path) -> None:
    got = _saved(_get(client, T2), tmp_path)
    kinds = sorted((u, r["type"]) for u, r in got["records"].items())
    # the index keys by address: the page is there as its repeat and as the original it repeats
    assert (f"{SITE}/style.css", "response") in kinds
    with zipfile.ZipFile(io.BytesIO(_get(client, T2).content)) as zf:
        lines = zf.read("indexes/index.cdx").decode().splitlines()
    root = [json.loads(ln.split(" ", 2)[2]) | {"ts": ln.split(" ")[1]} for ln in lines if '"' + SITE + '/"' in ln]
    assert {r["ts"] for r in root} == {T1, T2}
    assert got["package"]["mainPageDate"] == "2026-03-04T05:06:07Z"


@db
def test_what_may_not_be_shown_is_left_out_and_listed_missing(ingested, client, session, tmp_path) -> None:
    exc = Exclusion(id=new_ulid(), type="surt_exact", target=surt(f"{SITE}/style.css"), reason="test")
    session.add(exc)
    session.commit()
    try:
        got = _saved(_get(client, T1), tmp_path)
        assert f"{SITE}/style.css" not in got["records"]
        assert got["package"]["ia_foss"]["missing"] == [f"{SITE}/style.css"]
    finally:
        session.delete(session.get(Exclusion, exc.id))
        session.commit()


@db
def test_a_page_not_in_the_archive_is_404(ingested, client) -> None:
    assert _get(client, T1, "/never-captured.html").status_code == 404


@db
def test_limits_stop_the_search_and_say_so(ingested, client, monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(capture_export, "MAX_RECORDS", 2)
    got = _saved(_get(client, T1), tmp_path)
    assert len(got["records"]) == 2
    assert got["package"]["ia_foss"]["stopped"] == "too many files"


@db
def test_switched_off_with_the_raw_download(ingested, client, monkeypatch) -> None:
    monkeypatch.setattr(settings, "capture_export", False)
    assert _get(client, T1).status_code == 404


def test_bodies_are_read_however_they_were_sent() -> None:
    page = b"<html>hello</html>"
    assert capture_export._decoded(page, None) == page
    assert capture_export._decoded(gzip.compress(page), "gzip") == page
    assert capture_export._decoded(gzip.compress(page), None) == page  # compressed, not said
    assert capture_export._decoded(zlib.compress(page), "deflate") == page
    raw = zlib.compressobj(wbits=-15)
    assert capture_export._decoded(raw.compress(page) + raw.flush(), "deflate") == page
    assert capture_export._decoded(b"junk", "gzip") is None
    assert capture_export._decoded(page, "compress") is None


def test_pace_counts_a_page_as_many_downloads() -> None:
    app_module._export_hits.clear()
    assert not app_module._export_over_pace("v", 60, now=0, cost=50)
    assert app_module._export_over_pace("v", 60, now=1, cost=11)
    app_module._export_hits.clear()
