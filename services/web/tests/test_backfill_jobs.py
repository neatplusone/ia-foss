"""Backfill job runner — DB-backed, with a fake Wayback client (no network)."""

from __future__ import annotations

import pytest
from warcio.archiveiterator import ArchiveIterator

from ia_foss_web import backfill_jobs
from ia_foss_web.backfill import Fetched, parse_cdx
from ia_foss_web.config import settings
from ia_foss_web.models import Capture, ImportJob, StorageObject

CDX = """\
org,jobtest)/ 20050101000000 http://jobtest.org/ text/html 200 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 10
org,jobtest)/ 20060101000000 http://jobtest.org/ text/html 200 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 10
org,jobtest)/a 20050101000001 http://jobtest.org/a text/html 200 BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB 10
"""


class FakeClient:
    delay = 0.0

    def __init__(self, on_fetch=None):
        self.on_fetch = on_fetch

    def cdx(self, target, from_ts=None, to_ts=None):
        return parse_cdx(CDX)

    def fetch(self, row):
        if self.on_fetch:
            self.on_fetch()
        return Fetched(200, [("x-archive-orig-Content-Type", "text/html")], row.original.encode())

    def close(self):
        pass


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(backfill_jobs, "ensure_worker", lambda: None)  # run jobs by hand
    return tmp_path


def _cleanup(session):
    session.rollback()
    session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).delete(
        synchronize_session=False
    )
    session.query(StorageObject).filter(
        StorageObject.storage_key.like("backfill-jobtest.org-%")
    ).delete(synchronize_session=False)
    session.query(ImportJob).filter(ImportJob.source_ref.like("jobtest%")).delete(
        synchronize_session=False
    )
    session.commit()


def test_job_runs_to_done_and_indexes(ingested, session, store) -> None:
    try:
        job = backfill_jobs.create_job(session, "http://www.JobTest.org/", "2005", None)
        assert job["status"] == "queued" and job["site"] == "jobtest.org" and job["from"] == "2005"
        with pytest.raises(backfill_jobs.JobError) as dup:
            backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert dup.value.status == 409

        assert backfill_jobs.run_job(job["id"], client_factory=FakeClient) == "done"
        session.expire_all()
        done = next(j for j in backfill_jobs.list_jobs(session) if j["id"] == job["id"])
        assert done["status"] == "done"
        assert done["stats"]["captures"] == 3 and done["stats"]["indexed"] == 3
        assert (done["stats"]["responses"], done["stats"]["revisits"]) == (2, 1)
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3
        assert len(list(store.glob("backfill-jobtest.org-*.warc.gz"))) == 1
        assert list(store.glob("*partial")) == []

        # Starting the same import again fetches nothing: every capture is already held.
        again = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(again["id"], client_factory=FakeClient) == "done"
        session.expire_all()
        second = next(j for j in backfill_jobs.list_jobs(session) if j["id"] == again["id"])
        assert (second["stats"]["already"], second["stats"]["indexed"]) == (3, 0)
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3
    finally:
        _cleanup(session)


def test_cancel_stops_a_running_job_and_leaves_no_partial_file(ingested, session, store) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)

        def cancel_mid_run():
            from ia_foss_web.session import get_sessionmaker

            with get_sessionmaker()() as other:
                backfill_jobs.cancel_job(other, job["id"])

        result = backfill_jobs.run_job(
            job["id"], client_factory=lambda: FakeClient(on_fetch=cancel_mid_run)
        )
        assert result == "canceled"
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 0
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_rejects_bad_sites_and_unknown_jobs(ingested, session, store) -> None:
    for bad in ("", "localhost", "127.0.0.1", "not a site"):
        with pytest.raises(backfill_jobs.JobError):
            backfill_jobs.create_job(session, bad, None, None)
    with pytest.raises(backfill_jobs.JobError) as missing:
        backfill_jobs.cancel_job(session, "01AAAAAAAAAAAAAAAAAAAAAAAA")
    assert missing.value.status == 404


def test_interrupted_running_job_goes_back_to_the_queue(ingested, session, store) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        row = session.get(ImportJob, job["id"])
        row.status = "running"
        session.commit()
        backfill_jobs.resume_interrupted()
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert row.status == "queued" and row.record_state["resumes_in_a_row"] == 1
        shown = backfill_jobs.serialize(row)
        assert shown["resumed"] and shown["resumed"].endswith("Z")
    finally:
        _cleanup(session)


def test_cancel_during_the_last_download_publishes_nothing(ingested, session, store) -> None:
    """Cancel arrives while the FINAL capture is being fetched — after the last per-row check."""
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        calls = {"n": 0}

        def cancel_on_last_fetch():
            calls["n"] += 1
            if calls["n"] == 2:  # two distinct payloads are fetched; this is the last one
                from ia_foss_web.session import get_sessionmaker

                with get_sessionmaker()() as other:
                    backfill_jobs.cancel_job(other, job["id"])

        result = backfill_jobs.run_job(
            job["id"], client_factory=lambda: FakeClient(on_fetch=cancel_on_last_fetch)
        )
        assert result == "canceled"
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "canceled"
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 0
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_cancel_during_indexing_takes_the_captures_back(ingested, session, store, monkeypatch) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        real = backfill_jobs.ingest_stored

        def ingest_then_cancel(sess, path, **kw):
            out = real(sess, path, **kw)
            from ia_foss_web.session import get_sessionmaker

            with get_sessionmaker()() as other:
                backfill_jobs.cancel_job(other, job["id"])
            return out

        monkeypatch.setattr(backfill_jobs, "ingest_stored", ingest_then_cancel)
        assert backfill_jobs.run_job(job["id"], client_factory=FakeClient) == "canceled"
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "canceled"
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 0
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_import_anyway_goes_past_the_capture_limit(ingested, session, store, monkeypatch) -> None:
    try:
        monkeypatch.setattr(settings, "backfill_max_captures", 2)
        job = backfill_jobs.create_job(session, "jobtest.org", None, None, anyway=True)
        assert job["anyway"] is True
        assert backfill_jobs.run_job(job["id"], client_factory=FakeClient) == "done"
    finally:
        _cleanup(session)


def test_limits_fail_the_job_and_leave_nothing_behind(ingested, session, store, monkeypatch) -> None:
    try:
        monkeypatch.setattr(settings, "backfill_max_captures", 2)
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(job["id"], client_factory=FakeClient) == "failed"
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert row.status == "failed" and "limit" in row.stats["error"]
        assert row.stats["over_limit"] is True

        monkeypatch.setattr(settings, "backfill_max_captures", 50_000)
        monkeypatch.setattr(settings, "backfill_max_bytes", 5)
        job2 = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(job2["id"], client_factory=FakeClient) == "failed"
        session.expire_all()
        assert "MB" in session.get(ImportJob, job2["id"]).stats["error"]
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 0
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_a_back_off_wait_is_shown_and_can_be_cancelled(ingested, session, store, monkeypatch) -> None:
    """web.archive.org asks for a long wait; cancelling ends the job without waiting it out."""
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        seen = {}

        class Waiting(FakeClient):
            def fetch(self, row):
                self.pause(600.0)  # the job installs its own pause()
                return super().fetch(row)

        def fake_sleep(_s):
            from ia_foss_web.session import get_sessionmaker

            with get_sessionmaker()() as other:
                seen["until"] = other.get(ImportJob, job["id"]).stats.get("waiting_until")
                backfill_jobs.cancel_job(other, job["id"])

        monkeypatch.setattr(backfill_jobs.time, "sleep", fake_sleep)
        assert backfill_jobs.run_job(job["id"], client_factory=Waiting) == "canceled"
        assert seen["until"] and seen["until"].endswith("Z")
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_restart_removes_only_partial_files_no_waiting_job_owns(ingested, session, store) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        row = session.get(ImportJob, job["id"])
        row.status = "running"
        row.record_state = {"partial": "backfill-jobtest.org-20261117000000.warc.gz.job-partial"}
        session.commit()
        (store / "backfill-jobtest.org-20261117000000.warc.gz.job-partial").write_bytes(b"")
        (store / "backfill-jobtest.org-20261117000000.warc.gz.job-partial.journal").write_bytes(b"")
        (store / "backfill-jobtest.org-20261116000000.warc.gz.job-partial").write_bytes(b"x")
        (store / "backfill-jobtest.org-20261116000000.warc.gz.job-partial.journal").write_bytes(b"x")
        (store / "backfill-cli.org-20261116000000.warc.gz.partial").write_bytes(b"cli")
        (store / "backfill-jobtest.org-20261115000000.warc.gz").write_bytes(b"keep")
        backfill_jobs.resume_interrupted()
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "queued"
        assert sorted(p.name for p in store.glob("*")) == [
            "backfill-cli.org-20261116000000.warc.gz.partial",  # the command-line tool's, untouched
            "backfill-jobtest.org-20261115000000.warc.gz",
            "backfill-jobtest.org-20261117000000.warc.gz.job-partial",  # the waiting job's own
            "backfill-jobtest.org-20261117000000.warc.gz.job-partial.journal",
        ]
        # A person stops it while it waits: it stays stopped, and its file goes at the next look.
        backfill_jobs.cancel_job(session, job["id"])
        backfill_jobs.resume_interrupted()
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "canceled"
        assert len(list(store.glob("*job-partial*"))) == 0
    finally:
        _cleanup(session)


def test_a_client_that_cannot_start_fails_the_job_cleanly(ingested, session, store) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)

        def broken():
            raise OSError("bad certificate file")

        assert backfill_jobs.run_job(job["id"], client_factory=broken) == "failed"
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "failed"
    finally:
        _cleanup(session)


def test_rate_limited_job_says_what_is_missing_and_a_second_run_fetches_only_that(
    ingested, session, store
) -> None:
    """web.archive.org stops answering part-way: the job ends saying which captures are missing
    and why; starting the same import again asks only for those."""
    from ia_foss_web.backfill import RateLimited

    asked: list[str] = []

    class Limited(FakeClient):
        def fetch(self, row):
            if row.original.endswith("/a"):
                raise RateLimited
            asked.append(row.original)
            return super().fetch(row)

    class Healthy(FakeClient):
        def fetch(self, row):
            asked.append(row.original)
            return super().fetch(row)

    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(job["id"], client_factory=Limited) == "done"
        session.expire_all()
        first = next(j for j in backfill_jobs.list_jobs(session) if j["id"] == job["id"])
        assert first["incomplete"] is True
        assert (first["stats"]["indexed"], first["stats"]["failed"]) == (2, 1)
        assert first["stats"]["rate_limited"] is True
        assert first["missing"] == [
            {
                "url": "http://jobtest.org/a",
                "timestamp": "20050101000001",
                "why": "web.archive.org kept asking to slow down",
            }
        ]
        assert asked == ["http://jobtest.org/"]

        again = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(again["id"], client_factory=Healthy) == "done"
        session.expire_all()
        second = next(j for j in backfill_jobs.list_jobs(session) if j["id"] == again["id"])
        assert second["incomplete"] is False and second["missing"] == []
        assert (second["stats"]["already"], second["stats"]["indexed"]) == (2, 1)
        assert asked == ["http://jobtest.org/", "http://jobtest.org/a"]  # "/" not fetched twice
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3
    finally:
        _cleanup(session)


def test_a_job_that_fetched_nothing_is_failed_not_done(ingested, session, store) -> None:
    from ia_foss_web.backfill import RateLimited

    class Stuck(FakeClient):
        def fetch(self, row):
            raise RateLimited

    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(job["id"], client_factory=Stuck) == "failed"
        session.expire_all()
        got = next(j for j in backfill_jobs.list_jobs(session) if j["id"] == job["id"])
        assert got["status"] == "failed" and "slow down" in got["stats"]["error"]
        assert got["stats"]["failed"] == 3 and len(got["missing"]) == 3
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_asking_again_for_what_cannot_be_had_finishes_instead_of_failing(ingested, session, store) -> None:
    from ia_foss_web.backfill import Unfetchable

    class OneGone(FakeClient):
        def fetch(self, row):
            if row.timestamp == parse_cdx(CDX)[0].timestamp:
                raise Unfetchable("web.archive.org does not hand out this capture")
            return super().fetch(row)

    try:
        first = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(first["id"], client_factory=OneGone) == "done"
        again = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(again["id"], client_factory=OneGone) == "done"
        session.expire_all()
        got = next(j for j in backfill_jobs.list_jobs(session) if j["id"] == again["id"])
        assert got["status"] == "done" and "error" not in got["stats"]
        assert (got["stats"]["failed"], got["stats"]["unavailable"], got["stats"]["already"]) == (1, 1, 2)
        assert len(got["missing"]) == 1
        assert list(store.glob("*partial*")) == []
    finally:
        _cleanup(session)


def test_clearing_forgets_ended_imports_only_and_keeps_what_they_brought(ingested, session, store) -> None:
    from ia_foss_web.models import Capture

    try:
        done = backfill_jobs.create_job(session, "jobtest.org", None, None)
        assert backfill_jobs.run_job(done["id"], client_factory=FakeClient) == "done"
        session.expire_all()
        brought = session.query(Capture).count()
        assert brought > 0
        waiting = backfill_jobs.create_job(session, "jobtest.org/other", None, None)
        # only the named ones, when names are given
        assert backfill_jobs.clear_finished(session, []) == 0
        assert backfill_jobs.clear_finished(session, ["01NOSUCHJOB000000000000000"]) == 0
        assert backfill_jobs.clear_finished(session) == 1
        left = [j["id"] for j in backfill_jobs.list_jobs(session)]
        assert left == [waiting["id"]]  # an import still waiting is never cleared
        assert session.query(Capture).count() == brought  # and the captures stay
    finally:
        _cleanup(session)


# --- a restart in the middle of an import -----------------------------------------------------------


class Killed(BaseException):
    """Stands in for the engine process being killed: nothing below it gets to tidy up."""


def _killed_run(job_id, monkeypatch, **kw):
    """Run a job that is killed part-way: like a real kill, no clean-up code runs."""
    with monkeypatch.context() as m:
        m.setattr(backfill_jobs, "_remove", lambda *paths: None)
        with pytest.raises(Killed):
            backfill_jobs.run_job(job_id, **kw)


def _fetches(log):
    def factory():
        client = FakeClient()
        real = client.fetch

        def fetch(row):
            log.append(row.original)
            return real(row)

        client.fetch = fetch
        return client

    return factory


def _die_on(nth):
    calls = {"n": 0}

    def on_fetch():
        calls["n"] += 1
        if calls["n"] == nth:
            raise Killed

    return lambda: FakeClient(on_fetch=on_fetch)


def _warc_kinds(path):
    with open(path, "rb") as fh:
        return [r.rec_type for r in ArchiveIterator(fh, check_digests="raise")]


def test_a_killed_import_carries_on_and_fetches_only_the_rest(ingested, session, store, monkeypatch) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        _killed_run(job["id"], monkeypatch, client_factory=_die_on(2))  # "/" and its repeat are written
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert row.status == "running"
        partial = store / row.record_state["partial"]
        size = partial.stat().st_size
        assert size > 0
        with open(partial, "ab") as fh:  # and a record the kill cut in half
            fh.write(b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\xffhalf a record")

        backfill_jobs.resume_interrupted()
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert row.status == "queued" and row.stats["resumed"]
        assert partial.stat().st_size == size  # the broken tail is gone, the whole records stay

        fetched: list[str] = []
        assert backfill_jobs.run_job(job["id"], client_factory=_fetches(fetched)) == "done"
        assert fetched == ["http://jobtest.org/a"]
        session.expire_all()
        done = backfill_jobs.serialize(session.get(ImportJob, job["id"]))
        assert (done["stats"]["responses"], done["stats"]["revisits"], done["stats"]["indexed"]) == (2, 1, 3)
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3
        warcs = list(store.glob("*"))
        assert len(warcs) == 1 and warcs[0].name == partial.name.removesuffix(".job-partial")
        assert _warc_kinds(warcs[0]) == ["response", "revisit", "response"]  # no broken record got in
    finally:
        _cleanup(session)


def test_an_orderly_stop_puts_the_job_back_and_the_next_start_carries_on(
    ingested, session, store, monkeypatch
) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        monkeypatch.setattr(backfill_jobs, "_shutdown", backfill_jobs.threading.Event())
        # the engine is told to stop while the first capture is being fetched
        result = backfill_jobs.run_job(
            job["id"], client_factory=lambda: FakeClient(on_fetch=backfill_jobs._shutdown.set)
        )
        assert result == "queued"
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert row.status == "queued" and row.stats["resumed"]
        assert not row.record_state.get("resumes_in_a_row")  # an orderly stop is not a crash
        assert (store / row.record_state["partial"]).stat().st_size > 0

        backfill_jobs._shutdown.clear()
        backfill_jobs.resume_interrupted()  # keeps the waiting job's file
        fetched: list[str] = []
        assert backfill_jobs.run_job(job["id"], client_factory=_fetches(fetched)) == "done"
        assert fetched == ["http://jobtest.org/a"]
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3
        assert len(list(store.glob("*"))) == 1
    finally:
        _cleanup(session)


def test_a_stop_by_a_person_wins_over_an_orderly_stop(ingested, session, store, monkeypatch) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        monkeypatch.setattr(backfill_jobs, "_shutdown", backfill_jobs.threading.Event())

        def cancel_then_stop():
            from ia_foss_web.session import get_sessionmaker

            with get_sessionmaker()() as other:
                backfill_jobs.cancel_job(other, job["id"])
            backfill_jobs._shutdown.set()

        result = backfill_jobs.run_job(
            job["id"], client_factory=lambda: FakeClient(on_fetch=cancel_then_stop)
        )
        assert result == "canceled"
        backfill_jobs._shutdown.clear()
        backfill_jobs.resume_interrupted()
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "canceled"
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_a_job_that_keeps_being_cut_off_without_getting_further_is_failed(
    ingested, session, store, monkeypatch
) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        for n in range(1, backfill_jobs.MAX_RESUMES + 1):
            _killed_run(job["id"], monkeypatch, client_factory=_die_on(1))  # dies before any record
            backfill_jobs.resume_interrupted()
            session.expire_all()
            row = session.get(ImportJob, job["id"])
            assert (row.status, row.record_state["resumes_in_a_row"]) == ("queued", n)
        _killed_run(job["id"], monkeypatch, client_factory=_die_on(1))
        backfill_jobs.resume_interrupted()
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert row.status == "failed" and "Start it again" in row.stats["error"]
        assert list(store.glob("*")) == []
    finally:
        _cleanup(session)


def test_getting_further_starts_the_count_again(ingested, session, store, monkeypatch) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        row = session.get(ImportJob, job["id"])
        row.record_state = {"resumes_in_a_row": backfill_jobs.MAX_RESUMES}
        session.commit()
        _killed_run(job["id"], monkeypatch, client_factory=_die_on(2))  # two records written first
        backfill_jobs.resume_interrupted()
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        state = row.record_state
        assert (row.status, state["resumes_in_a_row"], state["kept"]) == ("queued", 1, 2)
    finally:
        _cleanup(session)


def test_killed_between_naming_the_file_and_indexing_it(ingested, session, store, monkeypatch) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)

        def die(*_a, **_k):
            raise Killed

        with monkeypatch.context() as m:
            m.setattr(backfill_jobs, "ingest_stored", die)
            _killed_run(job["id"], monkeypatch, client_factory=FakeClient)
        assert [p.name.endswith(".warc.gz") for p in store.glob("backfill-*.warc.gz")] == [True]
        backfill_jobs.resume_interrupted()
        fetched: list[str] = []
        assert backfill_jobs.run_job(job["id"], client_factory=_fetches(fetched)) == "done"
        assert fetched == []  # everything was in the file already
        session.expire_all()
        assert session.get(ImportJob, job["id"]).stats["indexed"] == 3
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3
        assert [p.name.endswith(".warc.gz") for p in store.glob("*")] == [True]
    finally:
        _cleanup(session)


def test_killed_after_indexing_but_before_saying_done(ingested, session, store, monkeypatch) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)

        def die(*_a, **_k):
            raise Killed

        with monkeypatch.context() as m:
            m.setattr(backfill_jobs, "_finish_published", die)
            _killed_run(job["id"], monkeypatch, client_factory=FakeClient)
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "running"
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3
        backfill_jobs.resume_interrupted()
        fetched: list[str] = []
        assert backfill_jobs.run_job(job["id"], client_factory=_fetches(fetched)) == "done"
        assert fetched == []
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert (row.status, row.stats["indexed"], row.stats["phase"]) == ("done", 3, "finished")
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 3  # not doubled
        assert [p.name.endswith(".warc.gz") for p in store.glob("*")] == [True]
    finally:
        _cleanup(session)


def test_only_one_process_works_the_queue(ingested, session, store, monkeypatch) -> None:
    mine, other = backfill_jobs._RunnerLock(), backfill_jobs._RunnerLock()
    monkeypatch.setattr(backfill_jobs._RunnerLock, "KEY", (0x49414653, 99))  # not the live queue's
    try:
        assert mine.ensure() and mine.ensure()
        assert not other.ensure()  # a second engine neither resumes nor runs anything
        mine.release()  # the first one is gone
        assert other.ensure()
    finally:
        mine.release()
        other.release()


def test_a_run_stops_at_once_when_the_queue_is_no_longer_this_process(ingested, session, store) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        result = backfill_jobs.run_job(job["id"], client_factory=FakeClient, still_runner=lambda: False)
        assert result == "lost"
        session.expire_all()
        assert session.get(ImportJob, job["id"]).status == "running"  # left for whoever holds it now
    finally:
        _cleanup(session)


def test_cut_off_after_indexing_is_finished_even_when_the_count_is_used_up(
    ingested, session, store, monkeypatch
) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        row = session.get(ImportJob, job["id"])
        row.record_state = {"resumes_in_a_row": backfill_jobs.MAX_RESUMES}
        session.commit()

        def die(*_a, **_k):
            raise Killed

        with monkeypatch.context() as m:
            m.setattr(backfill_jobs, "_finish_published", die)
            _killed_run(job["id"], monkeypatch, client_factory=FakeClient)
        backfill_jobs.resume_interrupted()
        session.expire_all()
        row = session.get(ImportJob, job["id"])
        assert (row.status, row.stats["indexed"]) == ("done", 3)  # not "failed": its captures are in
        assert [p.name.endswith(".warc.gz") for p in store.glob("*")] == [True]
    finally:
        _cleanup(session)


def test_a_kept_record_that_is_no_longer_wanted_means_starting_the_file_again(
    ingested, session, store, monkeypatch
) -> None:
    try:
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        _killed_run(job["id"], monkeypatch, client_factory=_die_on(2))  # "/" and its repeat written
        backfill_jobs.resume_interrupted()

        # web.archive.org now lists one capture fewer: the repeat of "/" is gone
        fetched: list[str] = []

        def factory():
            client = _fetches(fetched)()
            client.cdx = lambda *a, **k: [r for r in parse_cdx(CDX) if r.timestamp != "20060101000000"]
            return client

        assert backfill_jobs.run_job(job["id"], client_factory=factory) == "done"
        assert fetched == ["http://jobtest.org/", "http://jobtest.org/a"]  # from nothing again
        warcs = list(store.glob("*"))
        assert len(warcs) == 1 and _warc_kinds(warcs[0]) == ["response", "response"]
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 2
    finally:
        _cleanup(session)


def test_a_lock_lost_and_taken_again_does_not_count_as_held_all_along(ingested, monkeypatch) -> None:
    monkeypatch.setattr(backfill_jobs._RunnerLock, "KEY", (0x49414653, 98))
    lock = backfill_jobs._RunnerLock()
    try:
        assert lock.ensure()
        first = lock.generation
        lock._conn.invalidate()  # the connection breaks; the lock goes with it
        assert lock.ensure()  # free, so it can be taken again
        assert lock.generation == first + 1  # but work begun before must stop
    finally:
        lock.release()


def _old_import(store) -> None:
    """A WARC as imports wrote it before 35ed8e3, indexed: a page sent compressed stored without
    its Content-Encoding, a repeat of it, a redirect, a repeat of that redirect without its
    Location, and a page stored right."""
    import gzip
    import io as _io

    from warcio.statusandheaders import StatusAndHeaders
    from warcio.warcwriter import WARCWriter

    from ia_foss_web.backfill import _sha1_b32
    from ia_foss_web.ingest import ingest_stored

    path = store / "backfill-jobtest.org-old.warc.gz"
    with open(path, "wb") as fh:
        w = WARCWriter(fh, gzip=True)

        def response(url, date, status, headers, body):
            http = StatusAndHeaders(f"{status} X", headers, protocol="HTTP/1.1")
            w.write_record(w.create_warc_record(
                url, "response", payload=_io.BytesIO(body), http_headers=http,
                warc_headers_dict={"WARC-Date": date},
            ))

        def repeat(url, date, status, body, of, of_date):
            http = StatusAndHeaders(f"{status} OK", [("Content-Type", "text/html")], protocol="HTTP/1.1")
            w.write_record(w.create_revisit_record(
                url, f"sha1:{_sha1_b32(body)}", of, of_date, http_headers=http,
                warc_headers_dict={"WARC-Date": date},
            ))

        z = gzip.compress(b"<p>hello</p>")
        response("http://jobtest.org/z", "2005-01-01T00:00:00Z", 200, [("Content-Type", "text/html")], z)
        repeat("http://jobtest.org/z", "2006-01-01T00:00:00Z", 200, z,
               "http://jobtest.org/z", "2005-01-01T00:00:00Z")
        response("http://jobtest.org/r", "2005-01-01T00:00:01Z", 301,
                 [("Location", "http://jobtest.org/r/")], b"")
        repeat("http://jobtest.org/r", "2006-01-01T00:00:01Z", 301, b"",
               "http://jobtest.org/r", "2005-01-01T00:00:01Z")
        response("http://jobtest.org/q", "2005-01-01T00:00:03Z", 302,
                 [("Content-Type", "text/html")], b"<p>moved</p>")
        response("http://jobtest.org/ok", "2005-01-01T00:00:02Z", 200,
                 [("Content-Type", "text/plain")], b"fine")
    from ia_foss_web.session import get_sessionmaker

    with get_sessionmaker()() as s:
        ingest_stored(s, path, collection_slug=backfill_jobs.COLLECTION, visibility="public",
                      source="backfill")


REPAIR_CDX = """\
org,jobtest)/z 20050101000000 http://jobtest.org/z text/html 200 ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ 10
org,jobtest)/z 20060101000000 http://jobtest.org/z text/html 200 ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ 10
org,jobtest)/r 20050101000001 http://jobtest.org/r text/html 301 3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ 1
org,jobtest)/r 20060101000001 http://jobtest.org/r text/html 301 3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ 1
org,jobtest)/q 20050101000003 http://jobtest.org/q text/html 302 QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ 1
org,jobtest)/ok 20050101000002 http://jobtest.org/ok text/plain 200 OOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOO 4
"""


class RepairClient(FakeClient):
    def __init__(self):
        super().__init__()
        self.asked = []

    def cdx(self, target, from_ts=None, to_ts=None):
        return parse_cdx(REPAIR_CDX)

    def fetch(self, row):
        import gzip

        self.asked.append((row.original, row.timestamp))
        if row.original.endswith("/r"):
            return Fetched(301, [("x-archive-orig-Location", f"http://jobtest.org/r/?{row.timestamp}")], b"")
        if row.original.endswith("/q"):
            there = "https://web.archive.org/web/20050101000003id_/http://jobtest.org/login"
            return Fetched(302, [("Location", there), ("Content-Type", "text/html")], b"<p>moved</p>")
        if row.original.endswith("/z"):
            return Fetched(
                200, [("Content-Type", "text/html"), ("Content-Encoding", "gzip")],
                gzip.compress(b"<p>hello</p>"),
            )
        return Fetched(200, [("Content-Type", "text/plain")], b"fine")


def test_importing_again_fetches_and_replaces_what_an_earlier_import_stored_wrongly(
    ingested, session, store
) -> None:
    from ia_foss_web.replay import _read_meta

    try:
        _old_import(store)
        assert session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).count() == 6
        job = backfill_jobs.create_job(session, "jobtest.org", None, None)
        client = RepairClient()
        assert backfill_jobs.run_job(job["id"], client_factory=lambda: client) == "done"
        # the page sent compressed (its repeat is written again from it, not fetched) and the
        # redirect that lost its Location
        assert sorted(client.asked) == [
            ("http://jobtest.org/q", "20050101000003"),
            ("http://jobtest.org/r", "20060101000001"),
            ("http://jobtest.org/z", "20050101000000"),
        ]
        session.expire_all()
        done = next(j for j in backfill_jobs.list_jobs(session) if j["id"] == job["id"])
        assert (done["stats"]["already"], done["stats"]["repaired"]) == (2, 4)

        caps = session.query(Capture).filter(Capture.urlkey.like("org,jobtest)%")).all()
        assert len(caps) == 6  # each wrong one replaced, none duplicated
        meta = {
            (c.original_url, c.timestamp): _read_meta(backfill_jobs.store_from_settings(), c)
            for c in caps
        }
        assert meta[("http://jobtest.org/z", "20050101000000")][3] == "gzip"
        assert meta[("http://jobtest.org/z", "20060101000000")][3] == "gzip"
        assert meta[("http://jobtest.org/r", "20060101000001")][2] == "http://jobtest.org/r/?20060101000001"
        assert meta[("http://jobtest.org/q", "20050101000003")][2] == "http://jobtest.org/login"
        for c in caps:
            if c.refers_to_capture_id:
                assert session.get(Capture, c.refers_to_capture_id).record_type == "response"

        # Once repaired, importing again finds nothing to fetch.
        again = backfill_jobs.create_job(session, "jobtest.org", None, None)
        client2 = RepairClient()
        assert backfill_jobs.run_job(again["id"], client_factory=lambda: client2) == "done"
        assert client2.asked == []
    finally:
        _cleanup(session)
