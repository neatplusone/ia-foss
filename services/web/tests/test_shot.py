"""Screenshots: what is accepted as a picture, where it is kept, and who is shown it."""
# ruff: noqa: E501
from __future__ import annotations

import pytest
from _savekit import clean, html, install, png, png_chunk, restart, run
from fastapi.testclient import TestClient

from ia_foss_web import app as app_module
from ia_foss_web import exclusions, savejobs, savepage, shot
from ia_foss_web.config import settings
from ia_foss_web.models import Capture, Screenshot

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

PAGE = "https://shots.example/"


def test_a_plain_picture_is_accepted_and_reduced_to_the_picture() -> None:
    good = png()
    assert shot.clean_png(good) == (good, 1280, 4)
    assert shot.clean_png(png(colour=2))[1:] == (1280, 4)
    with_text = png(extra=png_chunk(b"tEXt", b"Comment\x00<script>alert(1)</script>") + png_chunk(b"eXIf", b"x" * 20))
    cleaned, w, h = shot.clean_png(with_text)
    assert cleaned == good and b"script" not in cleaned and (w, h) == (1280, 4)


@pytest.mark.parametrize(
    "data",
    [
        b"",
        b"GIF89a" + b"\x00" * 40,
        b"<html><script>alert(1)</script></html>",
        png()[:-5],  # cut short
        png(tail=b"<script>alert(1)</script>"),  # something after the picture
        png(tail=png()),  # two pictures
        png(width=1279),  # not the width that was asked for
        png(height=1)[:16] + (9000).to_bytes(4, "big") + png(height=1)[20:],  # header changed: checksum fails
        png()[:40] + bytes([png()[40] ^ 1]) + png()[41:],  # one bit flipped
        png(colour=3),  # not a plain colour picture
        b"\x89PNG\r\n\x1a\n" + png_chunk(b"IDAT", b"x") + png_chunk(b"IEND", b""),  # no header
        b"\x89PNG\r\n\x1a\n" + png()[8:33] + png_chunk(b"IEND", b""),  # no picture data
    ],
)
def test_anything_else_is_refused(data) -> None:
    with pytest.raises(shot.BadPicture):
        shot.clean_png(data)


def test_a_picture_taller_than_allowed_is_refused() -> None:
    assert shot.clean_png(png(height=6), max_height=6)[2] == 6
    with pytest.raises(shot.BadPicture):
        shot.clean_png(png(height=7), max_height=6)


def test_no_service_no_picture(monkeypatch) -> None:
    monkeypatch.setattr(settings, "shot_url", "http://127.0.0.1:1")
    monkeypatch.setattr(settings, "shot_token", "short")
    assert shot.configured() is False and shot.status() is None and shot.take(PAGE) is None
    monkeypatch.setattr(settings, "shot_token", "")
    assert shot.configured() is False
    monkeypatch.setattr(settings, "shot_token", "long-enough-secret-0123")
    monkeypatch.setattr(settings, "shot_url", "")
    assert shot.configured() is False
    # set up, but nothing answers there: not offered, and asking for one gives none
    monkeypatch.setattr(settings, "shot_url", "http://127.0.0.1:1")
    shot.forget_status()
    assert shot.configured() is True and shot.status() is None and shot.take(PAGE) is None
    assert savejobs.capabilities()["screenshot"] is False
    shot.forget_status()


@pytest.fixture
def web(_schema, monkeypatch, tmp_path, session):
    clean(session)
    w = install(monkeypatch, tmp_path)
    w.pages[PAGE] = html("a page", "Shots")
    yield w
    clean(session)


def picture(final: str = PAGE, visited: list[str] | None = None):
    return lambda _url: savepage.Picture(png(), 1280, 4, final, visited if visited is not None else [final])


def test_the_picture_is_stored_with_the_capture_and_served_as_a_picture(web, session) -> None:
    out = savepage.save_page(session, PAGE, picture=picture())
    assert out["screenshot"] is True
    row = session.query(Screenshot).one()
    assert (row.url, row.timestamp, row.width, row.height) == (PAGE, out["timestamp"], 1280, 4)
    assert row.storage_key == out["warc"]
    # the picture is not a capture: nothing of it shows up in the index of captured addresses
    assert session.query(Capture).filter(Capture.original_url.like("urn:%")).count() == 0
    assert session.query(Capture).filter_by(original_url=PAGE).count() == 1

    client = TestClient(app_module.app)
    got = client.get("/internal/screenshot", params={"url": PAGE, "ts": out["timestamp"]})
    assert got.status_code == 200 and got.headers["content-type"] == "image/png"
    assert got.headers["x-content-type-options"] == "nosniff" and got.content == png()
    for params in (
        {"url": PAGE, "ts": "20000101000000"},  # only the capture it was taken with
        {"url": "https://shots.example/other", "ts": out["timestamp"]},
        {"url": PAGE, "ts": "nonsense"},
        {"url": "", "ts": out["timestamp"]},
    ):
        assert client.get("/internal/screenshot", params=params).status_code == 404

    # hidden with the page, and back with it
    group = exclusions.add_exclusion(session, "site", "shots.example", "asked", "staff")["id"]
    assert client.get("/internal/screenshot", params={"url": PAGE, "ts": out["timestamp"]}).status_code == 404
    exclusions.lift_exclusion(session, group, "staff", "it may be shown again")
    assert client.get("/internal/screenshot", params={"url": PAGE, "ts": out["timestamp"]}).status_code == 200


def test_a_picture_of_somewhere_that_is_not_saved_here_is_not_kept(web, session) -> None:
    exclusions.add_exclusion(session, "site", "elsewhere.example", "asked", "staff")
    out = savepage.save_page(
        session, PAGE, picture=picture("https://shots.example/landed", [PAGE, "https://elsewhere.example/hop", "https://shots.example/landed"])
    )
    assert out["screenshot"] is False and any("screenshot" in n for n in out["notes"])
    assert session.query(Screenshot).count() == 0
    assert session.query(Capture).filter_by(original_url=PAGE).count() == 1  # the page itself is saved


def test_a_picture_that_shows_something_excluded_inside_the_page_is_not_kept(web, session) -> None:
    exclusions.add_exclusion(session, "site", "framed.example", "asked", "staff")
    pic = savepage.Picture(png(), 1280, 4, PAGE, [PAGE], ["https://cdn.example/x.js", "https://framed.example/their-page"])
    out = savepage.save_page(session, PAGE, picture=lambda _u: pic)
    assert out["screenshot"] is False and any("screenshot" in n for n in out["notes"])
    assert session.query(Screenshot).count() == 0
    restart()
    fine = savepage.Picture(png(), 1280, 4, PAGE, [PAGE], ["https://cdn.example/x.js"])
    assert savepage.save_page(session, "https://shots.example/two", picture=lambda _u: fine)["screenshot"] is True


def test_the_picture_counts_as_a_visit_to_where_the_page_redirects(web, session) -> None:
    web.pages["https://shots.example/go"] = savepage.Got(302, [("Location", "https://landed.example/")], b"")
    web.pages["https://landed.example/"] = html("landed")
    # the site the page redirects to has had its share of visits for now
    savepage._host_times["landed.example"] = [savepage.time.monotonic()] * savepage.HOST_SAVES
    out = savepage.save_page(session, "https://shots.example/go", picture=picture("https://landed.example/"))
    assert out["screenshot"] is False and any("visited a lot" in n for n in out["notes"])


def test_a_picture_shown_only_while_where_it_ended_up_is(web, session) -> None:
    out = savepage.save_page(session, PAGE, picture=picture("https://landed.example/", [PAGE, "https://landed.example/"]))
    assert out["screenshot"] is True
    client = TestClient(app_module.app)
    q = {"url": PAGE, "ts": out["timestamp"]}
    assert client.get("/internal/screenshot", params=q).status_code == 200
    exclusions.add_exclusion(session, "site", "landed.example", "asked", "staff")
    assert client.get("/internal/screenshot", params=q).status_code == 404


def test_no_picture_never_fails_the_save(web, session) -> None:
    def broken(_url):
        raise RuntimeError("the browser fell over")

    out = savepage.save_page(session, PAGE, picture=broken)
    assert out["screenshot"] is False and savepage.NO_PICTURE in out["notes"]
    restart()
    out = savepage.save_page(session, "https://shots.example/two", picture=lambda _u: None, save_errors=True)
    assert out["screenshot"] is False and savepage.NO_PICTURE in out["notes"]


def test_a_job_takes_the_picture_of_the_page_only_and_passes_the_ad_blocker_choice(web, session, monkeypatch) -> None:
    web.pages[PAGE] = html('<a href="/linked">l</a>', "Shots")
    web.pages["https://shots.example/linked"] = html("linked")
    asked: list[tuple[str, bool]] = []

    def take(url: str, *, block_ads: bool = True):
        asked.append((url, block_ads))
        return savepage.Picture(png(), 1280, 4, url, [url])

    monkeypatch.setattr(shot, "status", lambda: {"ok": True, "blocker": True})
    monkeypatch.setattr(shot, "take", take)
    assert savejobs.capabilities()["screenshot"] is True and savejobs.capabilities()["ad_blocker"] is True
    job = savejobs.create_job(session, {"url": PAGE, "actor": "user-1", "outlinks": True, "screenshot": True, "block_ads": False, "keep": True})
    assert job["options"]["screenshot"] is True and job["options"]["block_ads"] is False
    done = run(job["id"])
    assert [p.get("screenshot") for p in done["pages"]] == [True, False]
    assert asked == [(PAGE, False)]
    listed = {p["url"]: p["screenshot"] for p in savejobs.list_saved(session, "user-1")["pages"]}
    assert listed == {PAGE: True, "https://shots.example/linked": False}

    restart()
    again = savejobs.create_job(session, {"url": "https://shots.example/linked", "actor": "user-2", "screenshot": True})
    assert again["options"]["block_ads"] is True  # on unless switched off
