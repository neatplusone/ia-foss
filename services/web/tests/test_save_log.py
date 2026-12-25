"""Every save request is recorded with who asked and what came of it."""
# ruff: noqa: E501
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from ia_foss_web import app as app_module
from ia_foss_web import savepage
from ia_foss_web.config import settings
from ia_foss_web.models import SaveLog

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)


@pytest.fixture
def client(_schema) -> TestClient:
    return TestClient(app_module.app)


@pytest.fixture(autouse=True)
def _clean(session):
    yield
    session.rollback()
    session.query(SaveLog).delete()
    session.commit()


def test_a_saved_page_and_a_refused_one_are_both_recorded(client, session, monkeypatch) -> None:
    def fake_save(_session, url, **_kw):
        if "refused" in url:
            raise savepage.SaveError("That address is not on the public internet.", 400)
        return {"url": url, "timestamp": "20261117120000", "bytes": 1733, "status": 200}

    monkeypatch.setattr(savepage, "save_page", fake_save)

    ok = client.post("/internal/save", json={"url": "https://good.invalid/", "actor": "user-1"})
    assert ok.status_code == 200
    bad = client.post("/internal/save", json={"url": "http://refused.invalid/", "actor": "user-2"})
    assert bad.status_code == 400
    # the answer to the caller is unchanged by the record
    assert bad.json() == {"error": "That address is not on the public internet."}

    saves = client.get("/internal/saves").json()["saves"]
    assert [(s["actor"], s["url"], s["outcome"]) for s in saves] == [
        ("user-2", "http://refused.invalid/", 400),
        ("user-1", "https://good.invalid/", 200),
    ]
    assert saves[1]["timestamp"] == "20261117120000" and saves[1]["bytes"] == 1733
    assert saves[0]["note"] == "That address is not on the public internet."
    assert saves[0]["at"].endswith("Z") and len(saves[0]["at"]) == 20

    only = client.get("/internal/saves", params={"actor": "user-1"}).json()["saves"]
    assert [s["actor"] for s in only] == ["user-1"]


def test_oversized_and_missing_values_do_not_break_the_record(client, session, monkeypatch) -> None:
    def refuse(_session, _url, **_kw):
        raise savepage.SaveError("x" * 1000, 400)

    monkeypatch.setattr(savepage, "save_page", refuse)
    res = client.post("/internal/save", json={"url": "h" * 5000, "actor": "a" * 900})
    assert res.status_code == 400
    row = session.query(SaveLog).one()
    assert len(row.url) == 2000 and len(row.actor) == 255 and len(row.note) == 300

    client.post("/internal/save", json={})  # no address, nobody named
    assert session.query(SaveLog).count() == 2
    assert client.get("/internal/saves", params={"limit": 100000}).status_code == 200


def test_a_daily_allowance_counts_only_successful_saves_of_that_account(client, session, monkeypatch) -> None:
    def fake_save(_session, url, **_kw):
        if "refused" in url:
            raise savepage.SaveError("no", 400)
        return {"url": url, "timestamp": "20261117120000", "bytes": 1}

    monkeypatch.setattr(savepage, "save_page", fake_save)
    post = lambda actor, url, limit=2: client.post(  # noqa: E731
        "/internal/save", json={"url": url, "actor": actor, "daily_limit": limit}
    )
    assert post("member", "http://refused.invalid/").status_code == 400  # does not use allowance
    assert post("member", "https://a.invalid/").status_code == 200
    assert post("member", "https://b.invalid/").status_code == 200
    third = post("member", "https://c.invalid/")
    assert third.status_code == 429 and "limit" in third.json()["error"]
    # someone else, and a request with no allowance set (staff), are not affected
    assert post("other", "https://a.invalid/").status_code == 200
    unlimited = client.post("/internal/save", json={"url": "https://d.invalid/", "actor": "member"})
    assert unlimited.status_code == 200
    assert post("member", "https://e.invalid/", 0).status_code == 200
    assert session.query(SaveLog).filter(SaveLog.outcome == 429).count() == 1
    # pressing the button again and again adds no further records
    # (one new record here, because saves were let through since the last refusal)
    assert post("member", "https://f.invalid/").status_code == 429
    assert post("member", "https://g.invalid/").status_code == 429
    assert post("member", "https://h.invalid/").status_code == 429
    session.expire_all()
    assert session.query(SaveLog).filter(SaveLog.outcome == 429).count() == 2


def test_a_save_still_running_holds_its_place_in_the_allowance(client, session, monkeypatch) -> None:
    seen: list[int] = []

    def slow_save(_session, url, **_kw):
        # while this save runs, a second request from the same account arrives
        if not seen:
            seen.append(1)
            inner = client.post("/internal/save", json={"url": "https://second.invalid/", "actor": "m", "daily_limit": 1})
            seen.append(inner.status_code)
        return {"url": url, "timestamp": "20261117120000", "bytes": 1}

    monkeypatch.setattr(savepage, "save_page", slow_save)
    first = client.post("/internal/save", json={"url": "https://first.invalid/", "actor": "m", "daily_limit": 1})
    assert first.status_code == 200 and seen == [1, 429]


def test_old_records_are_dropped(client, session, monkeypatch) -> None:
    import datetime as dt

    from ia_foss_web.ids import new_ulid

    old = dt.datetime.now(dt.UTC) - dt.timedelta(days=200)
    session.add(SaveLog(id=new_ulid(), actor="x", url="https://old.invalid/", outcome=200, created_at=old))
    session.commit()
    monkeypatch.setattr(savepage, "save_page", lambda _s, url, **_k: {"url": url, "timestamp": "20261117120000"})
    for n in range(60):
        client.post("/internal/save", json={"url": f"https://n{n}.invalid/", "actor": "y"})
    session.expire_all()
    assert session.query(SaveLog).filter(SaveLog.url == "https://old.invalid/").count() == 0
    assert session.query(SaveLog).filter(SaveLog.outcome == 102).count() == 0


def test_a_save_cut_short_long_ago_does_not_hold_its_place(client, session, monkeypatch) -> None:
    import datetime as dt

    from ia_foss_web.ids import new_ulid

    stale = dt.datetime.now(dt.UTC) - dt.timedelta(hours=1)
    session.add(SaveLog(id=new_ulid(), actor="m", url="https://cut.invalid/", outcome=102, created_at=stale))
    session.commit()
    monkeypatch.setattr(savepage, "save_page", lambda _s, url, **_k: {"url": url, "timestamp": "20261117120000"})
    res = client.post("/internal/save", json={"url": "https://now.invalid/", "actor": "m", "daily_limit": 1})
    assert res.status_code == 200


def test_storage_figures_count_stored_files_and_what_each_account_saved(client, session) -> None:
    from ia_foss_web.ids import new_ulid
    from ia_foss_web.models import StorageObject

    before = client.get("/internal/storage").json()
    ids = [new_ulid(), new_ulid()]
    session.add(StorageObject(id=ids[0], storage_key="t/a.warc.gz", size=1000, status="sealed"))
    session.add(StorageObject(id=ids[1], storage_key="t/b.warc.gz", size=None, status="open"))
    for actor, outcome, size in [("u1", 200, 700), ("u1", 200, 300), ("u2", 200, 50), ("u2", 400, 9999), (None, 200, 5)]:
        session.add(SaveLog(id=new_ulid(), actor=actor, url="https://x.invalid/", outcome=outcome, bytes=size))
    session.commit()
    try:
        got = client.get("/internal/storage").json()
        assert int(got["usedBytes"]) - int(before["usedBytes"]) == 1000
        assert got["files"] - before["files"] == 2
        # refused saves and saves with no account are left out; biggest first
        assert got["savers"] == [
            {"actor": "u1", "bytes": "1000", "saves": 2},
            {"actor": "u2", "bytes": "50", "saves": 1},
        ]
    finally:
        session.query(StorageObject).filter(StorageObject.id.in_(ids)).delete(synchronize_session=False)
        session.commit()
