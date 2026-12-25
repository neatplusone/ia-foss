"""Save Page Now as a background job: linked pages, limits, stopping, restarts, lists, mail."""
# ruff: noqa: E501
from __future__ import annotations

import datetime as dt

import pytest
from _savekit import clean, html, install, job_row, restart, run
from fastapi.testclient import TestClient

from ia_foss_web import app as app_module
from ia_foss_web import exclusions, savejobs, savepage
from ia_foss_web.config import settings
from ia_foss_web.models import Capture, SavedPage, SaveJob, SaveLog, StorageObject
from ia_foss_web.session import get_sessionmaker

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

FRONT = "https://front.example/"
LINKS = (
    '<a href="/a">a</a> <a href="https://other.example/b">b</a> <a href="/a#again">a again</a>'
    ' <a href="#top">top</a> <a href="mailto:x@front.example">mail</a>'
    ' <a href="http://intranet.corp/secret">inside</a> <a href="ftp://front.example/file">ftp</a>'
    ' <a href="https://front.example/">itself</a>'
)


@pytest.fixture
def web(_schema, monkeypatch, tmp_path, session):
    clean(session)
    w = install(monkeypatch, tmp_path)
    w.pages[FRONT] = html(LINKS, "The front page")
    w.pages["https://front.example/a"] = html("page a", "Page A")
    w.pages["https://other.example/b"] = html("page b", "Page B")
    yield w
    clean(session)


def new_job(session, **body) -> dict:
    return savejobs.create_job(session, {"url": FRONT, "actor": "user-1", **body})


def by_url(job: dict) -> dict[str, dict]:
    return {p["url"]: p for p in job["pages"]}


def test_a_plain_save_is_one_page_and_done(web, session) -> None:
    job = new_job(session)
    assert job["status"] == "queued" and job["counts"]["waiting"] == 1
    done = run(job["id"])
    assert done["status"] == "done"
    assert [p["state"] for p in done["pages"]] == ["saved"]
    page = done["pages"][0]
    assert page["status"] == 200 and page["title"] == "The front page" and len(page["timestamp"]) == 14
    assert "log" not in page and "warc" not in page and "tries" not in page  # nothing internal is shown
    assert web.asked == [FRONT]  # the links were not followed
    assert done["wacz_until"] is not None and done["mail"] is None


def test_outlinks_are_saved_once_each_and_inside_addresses_are_refused(web, session) -> None:
    done = run(new_job(session, outlinks=True)["id"])
    pages = by_url(done)
    assert list(pages) == [
        FRONT, "https://front.example/a", "https://other.example/b", "http://intranet.corp/secret",
        "ftp://front.example/file",
    ] or list(pages) == [
        FRONT, "https://front.example/a", "https://other.example/b", "http://intranet.corp/secret",
    ]
    assert pages["https://front.example/a"]["state"] == "saved"
    assert pages["https://other.example/b"]["state"] == "saved"
    inside = pages["http://intranet.corp/secret"]
    assert inside["state"] == "skipped" and "private or local network" in inside["reason"]
    # one level only: nothing the linked pages link to, and nothing inside was ever asked for
    assert sorted(web.asked) == sorted([FRONT, "https://front.example/a", "https://other.example/b"])
    assert done["counts"]["saved"] == 3 and done["status"] == "done"
    # every page that was tried is on the record, like a page someone clicked for
    log = {(r.url, r.outcome) for r in session.query(SaveLog).all()}
    assert (FRONT, 200) in log and ("https://front.example/a", 200) in log
    assert ("http://intranet.corp/secret", 400) in log


def test_the_cap_on_linked_pages(web, session, monkeypatch) -> None:
    monkeypatch.setattr(settings, "save_outlinks_max", 1)
    done = run(new_job(session, outlinks=True)["id"])
    assert [p["url"] for p in done["pages"]] == [FRONT, "https://front.example/a"]
    monkeypatch.setattr(settings, "save_outlinks_max", 0)
    assert savejobs.capabilities()["outlinks"] is False
    restart()
    done = run(new_job(session, outlinks=True, actor="user-2")["id"])
    assert len(done["pages"]) == 1 and done["options"]["outlinks"] is False


def test_linked_pages_use_the_same_daily_allowance(web, session) -> None:
    done = run(new_job(session, outlinks=True, daily_limit=2)["id"])
    pages = by_url(done)
    assert pages["https://front.example/a"]["state"] == "saved"  # the second and last of the day
    assert pages["https://other.example/b"]["state"] == "skipped"
    assert pages["https://other.example/b"]["reason"] == savejobs.DAILY_LIMIT
    assert web.asked == [FRONT, "https://front.example/a"]
    restart()
    with pytest.raises(savejobs.JobError) as refused:
        new_job(session, daily_limit=2)
    assert refused.value.status == 429


def test_linked_pages_use_the_same_pace(web, session) -> None:
    job = new_job(session, outlinks=True, pace={"count": 2, "seconds": 600})
    savejobs._step(job["id"])  # the page itself: 1 of 2
    savejobs._step(job["id"])  # the first linked page: 2 of 2
    savejobs._step(job["id"])  # the next must wait
    now = savejobs.get_job(session, job["id"])
    session.rollback()
    assert now["counts"]["saved"] == 2 and now["status"] == "running"
    assert now["waiting_until"] is not None
    assert len(web.asked) == 2
    with pytest.raises(savejobs.JobError) as refused:  # and a new click is told the same
        savejobs.create_job(session, {"url": "https://other.example/b", "actor": "user-1", "pace": {"count": 2, "seconds": 600}})
    assert refused.value.status == 429


def test_a_burst_cannot_get_ahead_of_the_pace(web, session) -> None:
    import threading

    results: list[object] = []

    def ask(i: int) -> None:
        with get_sessionmaker()() as s:
            try:
                results.append(savejobs.create_job(
                    s, {"url": f"https://front.example/burst{i}", "actor": "visitor:burst", "pace": {"count": 1, "seconds": 600}}
                )["id"])
            except savejobs.JobError as exc:
                results.append(exc.status)

    threads = [threading.Thread(target=ask, args=(i,)) for i in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(str(r) for r in results if r == 429) == ["429"] * 5  # one got through, not six
    assert session.query(SaveLog).filter_by(actor="visitor:burst").count() == 1


def test_the_time_allowed_for_linked_pages(web, session) -> None:
    job = new_job(session, outlinks=True)
    savejobs._step(job["id"])
    with get_sessionmaker()() as s:
        row = s.get(SaveJob, job["id"])
        assert row.deadline is not None
        row.deadline = dt.datetime.now(dt.UTC) - dt.timedelta(seconds=1)
        s.commit()
    done = run(job["id"])
    assert done["status"] == "done" and done["counts"]["saved"] == 1
    assert {p["reason"] for p in done["pages"][1:]} == {savejobs.OUT_OF_TIME}
    assert web.asked == [FRONT]


def test_stopping_keeps_what_is_saved_and_fetches_nothing_more(web, session) -> None:
    job = new_job(session, outlinks=True)
    savejobs._step(job["id"])
    stopped = savejobs.cancel_job(session, job["id"])
    assert stopped["status"] == "canceled"
    assert [p["state"] for p in stopped["pages"]] == ["saved", "skipped", "skipped", "skipped"]
    assert stopped["pages"][1]["reason"] == savejobs.STOPPED
    savejobs._step(job["id"])
    assert web.asked == [FRONT]
    assert savejobs.cancel_job(session, job["id"])["status"] == "canceled"  # again changes nothing

    # a save stopped before it started gives its place in the day's allowance back
    restart()
    queued = savejobs.create_job(session, {"url": "https://other.example/b", "actor": "user-9", "daily_limit": 1})
    savejobs.cancel_job(session, queued["id"])
    assert session.query(SaveLog).filter_by(actor="user-9").one().outcome == 499
    assert savejobs.create_job(session, {"url": "https://front.example/a", "actor": "user-9", "daily_limit": 1})


def test_a_page_stopped_while_it_is_fetched_is_not_published(web, session) -> None:
    job = new_job(session)

    def stop_now(_url: str) -> None:
        with get_sessionmaker()() as s:
            savejobs.cancel_job(s, job["id"])

    web.before_fetch = stop_now
    savejobs._step(job["id"])
    assert job_row(job["id"]).status == "canceled"
    assert session.query(StorageObject).filter(StorageObject.storage_key.like("save-front%")).count() == 0
    assert session.query(SaveLog).filter_by(url=FRONT).one().outcome == 499
    assert not list(savejobs.Path(settings.warc_store_dir).glob("save-*"))


class Crash(BaseException):
    """The process dying in the middle of something."""


def test_after_a_restart_a_published_page_is_not_fetched_again(web, session, monkeypatch) -> None:
    job = new_job(session, keep=True)
    real = savepage.save_page

    def save_then_die(*a, **kw):
        real(*a, **kw)
        raise Crash

    monkeypatch.setattr(savepage, "save_page", save_then_die)
    with pytest.raises(Crash):
        savejobs._step(job["id"])
    monkeypatch.setattr(savepage, "save_page", real)
    assert job_row(job["id"]).pages[0]["state"] == "waiting"  # the job never heard how it went
    restart()
    done = run(job["id"])
    assert done["status"] == "done" and done["pages"][0]["state"] == "saved"
    assert web.asked == [FRONT]  # once
    assert session.query(SaveLog).filter_by(url=FRONT).one().outcome == 200
    assert session.query(SavedPage).filter_by(actor="user-1").count() == 1


def test_after_a_restart_the_linked_pages_are_still_saved(web, session, monkeypatch) -> None:
    job = new_job(session, outlinks=True, keep=True)
    real = savepage.save_page

    def save_then_die(*a, **kw):
        real(*a, **kw)
        raise Crash

    monkeypatch.setattr(savepage, "save_page", save_then_die)
    with pytest.raises(Crash):
        savejobs._step(job["id"])
    monkeypatch.setattr(savepage, "save_page", real)
    restart()
    done = run(job["id"])
    pages = by_url(done)
    assert done["status"] == "done" and done["counts"]["saved"] == 3
    assert pages[FRONT]["title"] == "The front page"  # read again from the stored copy
    assert pages["https://front.example/a"]["state"] == "saved"
    assert pages["http://intranet.corp/secret"]["state"] == "skipped"
    assert web.asked.count(FRONT) == 1
    assert {r.outcome for r in session.query(SaveLog).filter(SaveLog.url.like("https://%"))} == {200}


def test_after_a_restart_an_unpublished_page_is_fetched_again_but_not_for_ever(web, session, monkeypatch) -> None:
    job = new_job(session)
    real = savepage.save_page

    def die(*_a, **_kw):
        raise Crash

    monkeypatch.setattr(savepage, "save_page", die)
    with pytest.raises(Crash):
        savejobs._step(job["id"])
    monkeypatch.setattr(savepage, "save_page", real)
    restart()
    done = run(job["id"])
    assert done["status"] == "done" and web.asked == [FRONT]

    restart()
    again = savejobs.create_job(session, {"url": "https://other.example/b", "actor": "user-1"})
    monkeypatch.setattr(savepage, "save_page", die)
    for _ in range(savejobs.MAX_TRIES):
        with pytest.raises(Crash):
            savejobs._step(again["id"])
    savejobs._step(again["id"])
    ended = job_row(again["id"])
    assert ended.status == "failed" and ended.pages[0]["reason"] == savejobs.CUT_OFF


def test_a_page_that_cannot_be_saved_fails_the_job_with_the_reason(web, session) -> None:
    with pytest.raises(savejobs.JobError) as refused:  # refused at once, nothing queued
        savejobs.create_job(session, {"url": "http://intranet.corp/", "actor": "user-1"})
    assert refused.value.status == 400 and session.query(SaveJob).count() == 0

    job = savejobs.create_job(session, {"url": "https://front.example/missing", "actor": "user-1", "save_errors": False})
    done = run(job["id"])
    assert done["status"] == "failed" and done["pages"][0]["state"] == "skipped"
    assert done["error"] and done["wacz_until"] is None


def test_an_excluded_address_is_refused_as_page_and_as_link(web, session) -> None:
    exclusions.add_exclusion(session, "site", "other.example", "asked", "staff")
    done = run(new_job(session, outlinks=True)["id"])
    assert by_url(done)["https://other.example/b"]["state"] == "skipped"
    assert "https://other.example/b" not in web.asked
    with pytest.raises(savejobs.JobError) as refused:
        savejobs.create_job(session, {"url": "https://other.example/b", "actor": "user-1"})
    assert refused.value.status == 451


def test_only_so_many_saves_at_once_per_person(web, session) -> None:
    for i in range(savejobs.MAX_ACTIVE_PER_VISITOR):
        savejobs.create_job(session, {"url": f"https://front.example/p{i}", "actor": "visitor:abc"})
    with pytest.raises(savejobs.JobError) as refused:
        savejobs.create_job(session, {"url": "https://front.example/more", "actor": "visitor:abc"})
    assert refused.value.status == 429
    assert session.query(SaveLog).filter_by(url="https://front.example/more").one().outcome == 429
    savejobs.create_job(session, {"url": "https://front.example/more", "actor": "visitor:other"})  # someone else may


def test_my_web_archive_is_kept_per_account_and_private(web, session) -> None:
    run(new_job(session, outlinks=True, keep=True)["id"])
    mine = savejobs.list_saved(session, "user-1")
    assert {p["url"] for p in mine["pages"]} == {FRONT, "https://front.example/a", "https://other.example/b"}
    assert {p["title"] for p in mine["pages"]} == {"The front page", "Page A", "Page B"}
    assert savejobs.list_saved(session, "user-2")["pages"] == []
    entry = mine["pages"][0]
    assert savejobs.remove_saved(session, "user-2", entry["id"]) is False  # not theirs to remove
    assert savejobs.remove_saved(session, "user-1", entry["id"]) is True
    assert len(savejobs.list_saved(session, "user-1")["pages"]) == 2
    # the capture itself is still in the archive
    assert session.query(Capture).filter_by(original_url=entry["url"], timestamp=entry["timestamp"]).count() == 1
    first = savejobs.list_saved(session, "user-1", limit=1)
    assert len(first["pages"]) == 1 and first["next"]
    assert len(savejobs.list_saved(session, "user-1", limit=1, before=first["next"])["pages"]) == 1
    assert savejobs.forget_account(session, "user-1") == 2


def test_without_an_account_nothing_is_kept_and_no_mail_is_asked(web, session) -> None:
    job = savejobs.create_job(
        session, {"url": FRONT, "actor": "visitor:abc", "keep": True, "mail": True, "mail_wacz": True, "mail_to": "f" * 64}
    )
    assert job["options"]["keep"] is False and job["options"]["mail"] is False and job["options"]["mail_wacz"] is False
    done = run(job["id"])
    assert done["mail"] is None and done["mail_to"] is None
    assert session.query(SavedPage).count() == 0
    # an account that did not tick the box is not listed either; mail needs the address's fingerprint
    restart()
    plain = run(savejobs.create_job(session, {"url": "https://front.example/a", "actor": "user-1", "mail": True})["id"])
    assert plain["mail"] is None and session.query(SavedPage).count() == 0


def test_mail_is_handed_to_one_sender_at_a_time(web, session) -> None:
    job = new_job(session, mail=True, mail_to="f" * 64)
    assert savejobs.mail_due(session) == []  # not finished yet
    run(job["id"])
    due = savejobs.mail_due(session)
    assert [d["id"] for d in due] == [job["id"]] and due[0]["lease"] and due[0]["mail_to"] == "f" * 64
    assert savejobs.mail_due(session) == []  # leased
    assert savejobs.mail_done(session, job["id"], "someone-else", "sent") is False
    assert savejobs.mail_done(session, job["id"], due[0]["lease"], "retry") is True
    assert savejobs.mail_due(session) == []  # later, not now
    with get_sessionmaker()() as s:
        s.get(SaveJob, job["id"]).mail_leased_until = dt.datetime.now(dt.UTC) - dt.timedelta(seconds=1)
        s.commit()
    again = savejobs.mail_due(session)
    assert len(again) == 1 and again[0]["lease"] != due[0]["lease"]
    assert savejobs.mail_done(session, job["id"], due[0]["lease"], "sent") is False  # the old lease is void
    assert savejobs.mail_done(session, job["id"], again[0]["lease"], "sent") is True
    assert savejobs.get_job(session, job["id"])["mail"] == {"state": "sent", "note": None}
    assert savejobs.mail_due(session) == []
    assert savejobs.mail_done(session, job["id"], again[0]["lease"], "sent") is False  # once


def test_mail_is_given_up_after_a_few_tries_and_capped_per_day(web, session, monkeypatch) -> None:
    job = new_job(session, mail_wacz=True, mail_to="f" * 64)
    run(job["id"])
    for _ in range(savejobs.MAIL_ATTEMPTS):
        (due,) = savejobs.mail_due(session)
        savejobs.mail_done(session, job["id"], due["lease"], "retry")
        with get_sessionmaker()() as s:
            s.get(SaveJob, job["id"]).mail_leased_until = None
            s.commit()
    assert savejobs.mail_due(session) == []
    assert savejobs.get_job(session, job["id"])["mail"]["state"] == "dropped"

    monkeypatch.setattr(settings, "save_mail_daily", 1)
    restart()
    capped = savejobs.create_job(session, {"url": "https://front.example/a", "actor": "user-1", "mail": True, "mail_to": "f" * 64})
    assert capped["options"]["mail"] is False and capped["notes"]


def test_a_failed_save_still_sends_the_mail_that_was_asked_for(web, session) -> None:
    job = savejobs.create_job(
        session, {"url": "https://front.example/missing", "actor": "user-1", "save_errors": False, "mail": True, "mail_to": "f" * 64}
    )
    assert run(job["id"])["status"] == "failed"
    assert [d["id"] for d in savejobs.mail_due(session)] == [job["id"]]


def test_error_pages_are_refused_after_a_redirect_too(web, session) -> None:
    web.pages["https://front.example/moved"] = savepage.Got(302, [("Location", "/missing")], b"")
    job = savejobs.create_job(session, {"url": "https://front.example/moved", "actor": "user-1", "save_errors": False})
    assert run(job["id"])["status"] == "failed"
    restart()
    kept = savejobs.create_job(session, {"url": "https://front.example/moved", "actor": "user-1", "save_errors": True})
    done = run(kept["id"])
    assert done["status"] == "done" and done["pages"][0]["status"] == 404


def test_the_endpoints_the_web_app_uses(web, session) -> None:
    client = TestClient(app_module.app)
    assert client.get("/internal/save/options").json() == {
        "outlinks": True, "outlinks_max": settings.save_outlinks_max, "screenshot": False,
        "ad_blocker": False, "wacz_days": settings.save_wacz_days,
    }
    made = client.post("/internal/save/jobs", json={"url": FRONT, "actor": "user-1", "outlinks": True, "screenshot": True})
    assert made.status_code == 201
    job = made.json()["job"]
    assert job["options"]["screenshot"] is False  # asked for, but there is no browser here
    assert client.post("/internal/save/jobs", json={"url": "http://localhost/", "actor": "user-1"}).status_code == 400
    assert client.get(f"/internal/save/jobs/{job['id']}/wacz").status_code == 409  # not finished
    run(job["id"])
    got = client.get(f"/internal/save/jobs/{job['id']}").json()["job"]
    assert got["status"] == "done" and got["counts"]["saved"] == 3
    assert client.get("/internal/save/jobs/01JD0000000000000000000000").status_code == 404
    assert client.get("/internal/save/jobs/not-an-id").status_code == 404
    assert client.post(f"/internal/save/jobs/{job['id']}/cancel").json()["job"]["status"] == "done"
    assert client.get("/internal/save/mine", params={"actor": "user-1"}).json() == {"pages": [], "next": None}
    assert client.get("/internal/save/mine", params={"actor": "visitor:abc"}).json()["pages"] == []
    assert client.delete("/internal/save/mine/01JD0000000000000000000000", params={"actor": "user-1"}).status_code == 404
    assert client.post("/internal/save/mail/due").json() == {"jobs": []}
    assert client.post(f"/internal/save/mail/{job['id']}", json={"lease": "x", "outcome": "sent"}).status_code == 409
    # the single-page endpoint still answers as before, without the list of links
    restart()
    one = client.post("/internal/save", json={"url": "https://front.example/a", "actor": "user-1"})
    assert one.status_code == 200 and "outlinks" not in one.json()


def test_callers_from_a_refused_network_are_recognised() -> None:
    import ipaddress

    denied = [ipaddress.ip_network("172.30.251.0/28")]
    assert app_module._is_denied("172.30.251.2", denied) is True
    assert app_module._is_denied("::ffff:172.30.251.2", denied) is True  # the same caller, spelt as IPv6
    assert app_module._is_denied("172.30.250.9", denied) is False
    assert app_module._is_denied("172.30.251.16", denied) is False
    assert app_module._is_denied("::1", denied) is False
    assert app_module._is_denied(None, denied) is False
    assert app_module._is_denied("172.30.251.2", []) is False


def test_queue_locks_do_not_share_a_number():
    """Both engines may live in one database; a lock number used twice stops one of the queues."""
    import re
    from pathlib import Path

    from ia_foss_web import backfill_jobs, savejobs

    api = Path(__file__).resolve().parents[3] / "apps/api/src/import/runnerLock.ts"
    m = re.search(r"IMPORT_QUEUE_KEY = \[(0x[0-9a-fA-F]+), (\d+)\]", api.read_text())
    assert m, "the items service's lock key moved: update this test"
    keys = [backfill_jobs._RunnerLock.KEY, (int(m.group(1), 16), int(m.group(2))), savejobs._SaveQueueLock.KEY]
    assert len(set(keys)) == len(keys), keys
