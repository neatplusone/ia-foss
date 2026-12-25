"""The WACZ file of a save: built, then read back the way a viewer reads it."""
# ruff: noqa: E501
from __future__ import annotations

import hashlib
import io
import json
import zipfile

import pytest
from _savekit import clean, html, install, png, run
from fastapi.testclient import TestClient
from warcio.archiveiterator import ArchiveIterator

from ia_foss_web import app as app_module
from ia_foss_web import exclusions, savejobs, savepage, shot, wacz
from ia_foss_web.config import settings
from ia_foss_web.models import SaveJob

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

FRONT = "https://pack.example/"
STYLE = "https://pack.example/s.css"
LINKED = "https://linked.example/page"


@pytest.fixture
def job(_schema, monkeypatch, tmp_path, session):
    clean(session)
    web = install(monkeypatch, tmp_path)
    web.pages[FRONT] = html(f'<link rel="stylesheet" href="/s.css"><a href="{LINKED}">l</a>', "Packed")
    web.pages[STYLE] = savepage.Got(200, [("Content-Type", "text/css")], b"body{color:red}")
    web.pages[LINKED] = html("the linked page", "Linked")
    monkeypatch.setattr(shot, "status", lambda: {"ok": True, "blocker": False})
    monkeypatch.setattr(shot, "take", lambda url, **_kw: savepage.Picture(png(), 1280, 4, url, [url]))
    made = savejobs.create_job(session, {"url": FRONT, "actor": "user-1", "outlinks": True, "screenshot": True})
    done = run(made["id"])
    assert done["status"] == "done" and done["counts"]["saved"] == 2
    yield session.get(SaveJob, made["id"])
    clean(session)


def read_back(path) -> dict:
    """Open a WACZ as a viewer would and check everything it promises about itself."""
    with zipfile.ZipFile(path) as zf:
        names = zf.namelist()
        assert all(i.compress_type == zipfile.ZIP_STORED for i in zf.infolist())  # readable by offset
        package_bytes = zf.read("datapackage.json")
        package = json.loads(package_bytes)
        assert package["profile"] == "data-package" and package["wacz_version"] == "1.1.1"
        assert package["created"].endswith("Z") and package["software"]
        digest = json.loads(zf.read("datapackage-digest.json"))
        assert digest == {"path": "datapackage.json", "hash": "sha256:" + hashlib.sha256(package_bytes).hexdigest()}
        # every file is listed with its true size and hash, and nothing is in the zip unlisted
        listed = {r["path"]: r for r in package["resources"]}
        assert set(listed) == set(names) - {"datapackage.json", "datapackage-digest.json"}
        for path_in_zip, res in listed.items():
            data = zf.read(path_in_zip)
            assert res["bytes"] == len(data) and res["hash"] == "sha256:" + hashlib.sha256(data).hexdigest()
            assert res["name"] == path_in_zip.rsplit("/", 1)[-1]
        warcs = [n for n in names if n.startswith("archive/")]
        assert warcs and all(n.endswith(".warc.gz") for n in warcs)
        assert "indexes/index.cdx" in names and "pages/pages.jsonl" in names

        # the index: sorted CDXJ, and every line leads to exactly the record it names
        lines = zf.read("indexes/index.cdx").decode().splitlines()
        assert lines == sorted(lines)
        found: dict[str, dict] = {}
        for line in lines:
            key, stamp, raw = line.split(" ", 2)
            entry = json.loads(raw)
            assert len(stamp) == 14 and stamp.isdigit() and key
            member = zf.read("archive/" + entry["filename"])
            chunk = member[int(entry["offset"]) : int(entry["offset"]) + int(entry["length"])]
            (record,) = list(ArchiveIterator(io.BytesIO(chunk)))
            assert record.rec_headers["WARC-Target-URI"] == entry["url"]
            found[entry["url"]] = {**entry, "type": record.rec_type}
        # nothing is in a WARC that the index does not lead to
        total = sum(sum(1 for _ in ArchiveIterator(io.BytesIO(zf.read(n)))) for n in warcs)
        assert total == len(lines)

        page_lines = [json.loads(ln) for ln in zf.read("pages/pages.jsonl").decode().splitlines()]
        assert page_lines[0]["format"] == "json-pages-1.0" and page_lines[0]["id"]
        for p in page_lines[1:]:
            assert p["url"] in found and p["ts"].endswith("Z") and len(p["ts"]) == 20 and p["id"]
        return {"package": package, "records": found, "pages": page_lines[1:], "warcs": warcs}


def test_the_package_reads_back_complete(job, session) -> None:
    path = wacz.build(session, job)
    try:
        got = read_back(path)
    finally:
        path.unlink()
    assert set(got["records"]) == {FRONT, STYLE, LINKED, "urn:view:" + FRONT}
    assert got["records"]["urn:view:" + FRONT]["type"] == "resource"
    assert got["records"]["urn:view:" + FRONT]["mime"] == "image/png"
    assert got["records"][FRONT]["status"] == "200" and got["records"][FRONT]["mime"] == "text/html"
    assert [p["url"] for p in got["pages"]] == [FRONT, LINKED]
    assert [p.get("title") for p in got["pages"]] == ["Packed", "Linked"]
    assert got["package"]["mainPageUrl"] == FRONT and got["package"]["mainPageDate"] == got["pages"][0]["ts"]
    assert len(got["warcs"]) == 2
    assert not list(savejobs.Path(settings.warc_store_dir).glob(".wacz-*"))  # nothing left lying about


def test_what_is_not_shown_any_more_is_left_out(job, session) -> None:
    exclusions.add_exclusion(session, "site", "linked.example", "asked", "staff")
    path = wacz.build(session, job)
    try:
        got = read_back(path)
    finally:
        path.unlink()
    assert LINKED not in got["records"] and [p["url"] for p in got["pages"]] == [FRONT]
    assert len(got["warcs"]) == 1

    # the page itself hidden: its picture goes with it, and then there is nothing to give
    exclusions.add_exclusion(session, "site", "pack.example", "asked", "staff")
    with pytest.raises(wacz.WaczError) as refused:
        wacz.build(session, job)
    assert refused.value.status == 404
    assert not list(savejobs.Path(settings.warc_store_dir).glob(".wacz-*"))


def test_limits_on_building(job, session, monkeypatch) -> None:
    monkeypatch.setattr(settings, "save_wacz_max_bytes", 10)
    with pytest.raises(wacz.WaczError) as too_large:
        wacz.build(session, job)
    assert too_large.value.status == 413
    monkeypatch.setattr(settings, "save_wacz_max_bytes", 1 << 30)
    monkeypatch.setattr(settings, "backfill_min_free_bytes", 1 << 60)
    with pytest.raises(wacz.WaczError) as no_room:
        wacz.build(session, job)
    assert no_room.value.status == 507
    monkeypatch.setattr(settings, "backfill_min_free_bytes", 0)
    assert wacz._one_at_a_time.acquire(blocking=False)
    try:
        with pytest.raises(wacz.WaczError) as busy:
            wacz.build(session, job)
        assert busy.value.status == 429
    finally:
        wacz._one_at_a_time.release()


def test_the_download_endpoint_and_its_time_limit(job, session, monkeypatch) -> None:
    client = TestClient(app_module.app)
    res = client.get(f"/internal/save/jobs/{job.id}/wacz")
    assert res.status_code == 200 and res.headers["content-type"] == "application/wacz"
    assert "attachment" in res.headers["content-disposition"] and ".wacz" in res.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
        assert "datapackage.json" in zf.namelist()
    assert not list(savejobs.Path(settings.warc_store_dir).glob(".wacz-*"))  # removed once sent
    monkeypatch.setattr(settings, "save_wacz_days", 0)
    assert savejobs.serialize(job)["wacz_until"] is None
    assert client.get(f"/internal/save/jobs/{job.id}/wacz").status_code == 410
    assert client.get("/internal/save/jobs/01JD0000000000000000000000/wacz").status_code == 404
