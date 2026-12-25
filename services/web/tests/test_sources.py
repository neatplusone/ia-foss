"""WARC files kept in items, shown in the web archive (sources.py, CONTRACT §11.1).

The whole way through the HTTP routes the items service uses: a file is sent, indexed hidden,
shown, hidden again, forgotten — and nothing late or stale can bring it back.
"""

from __future__ import annotations

import datetime as _dt
import gzip
import hashlib
import io
import secrets
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from surt import surt
from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

import ia_foss_web.app as app_module
from ia_foss_web import sources
from ia_foss_web.app import app
from ia_foss_web.config import settings
from ia_foss_web.models import Capture, Source, StorageObject

HOST = "uploaded-example.test"


@pytest.fixture
def store_dir(tmp_path, monkeypatch, _schema):
    d = tmp_path / "warc"
    d.mkdir()
    monkeypatch.setattr(settings, "warc_store_dir", str(d))
    monkeypatch.setattr(settings, "warc_backend", "local")
    monkeypatch.setattr(settings, "internal_token", None)
    monkeypatch.setattr(app_module, "_warc_store", None)
    return d


@pytest.fixture
def client(store_dir) -> TestClient:
    return TestClient(app)


def _warc(pages: dict[str, bytes], *, one_stream: bool = False, date: str = "2026-03-04T05:06:07Z") -> bytes:
    buf = io.BytesIO()
    w = WARCWriter(buf, gzip=not one_stream)
    for path, body in pages.items():
        http = StatusAndHeaders("200 OK", [("Content-Type", "text/html")], protocol="HTTP/1.1")
        rec = w.create_warc_record(
            f"https://{HOST}{path}",
            "response",
            payload=io.BytesIO(body),
            http_headers=http,
            warc_headers_dict={"WARC-Date": date},
        )
        w.write_record(rec)
    raw = buf.getvalue()
    return gzip.compress(raw) if one_stream else raw


def _sid() -> str:
    return "src" + secrets.token_hex(8)


def _put(client, sid, data: bytes, gen=1, vis="public", token: str | None = None):
    headers = {"x-sha256": hashlib.sha256(data).hexdigest(), "content-length": str(len(data))}
    if token:
        headers["x-ia-internal-token"] = token
    return client.put(
        f"/internal/sources/{sid}/file?generation={gen}&identifier=item-x&filename=site.warc.gz&visibility={vis}",
        content=data,
        headers=headers,
    )


def _sync(client, sid, gen, desired="publish", vis="public"):
    r = client.post(
        "/internal/sources/sync",
        json={"rows": [{"id": sid, "generation": gen, "desired": desired, "visibility": vis}]},
    )
    assert r.status_code == 200, r.text
    return r.json()["rows"][0]


def _work(session):
    while sources.index_one(session):
        pass


def _shown(client, path: str, ts: str = "20260304050607") -> int:
    return client.get(f"/web/{ts}id_/{HOST}{path}").status_code


def test_sent_indexed_and_shown_then_withdrawn_and_shown_again(client, session):
    sid = _sid()
    data = _warc({"/a": b"<p>page a</p>"})
    assert _sync(client, sid, 1)["state"] == "missing"
    r = _put(client, sid, data)
    assert r.status_code == 200 and r.json()["state"] == "stored"
    assert _shown(client, "/a") == 404  # not before indexing
    _work(session)
    row = session.get(Source, sid)
    session.refresh(row)
    assert row.state == "published" and row.stats["captures_written"] == 1
    assert _shown(client, "/a") == 200

    assert _sync(client, sid, 2, "withdraw")["state"] == "withdrawn"
    assert _shown(client, "/a") == 404
    assert _sync(client, sid, 3, "publish")["state"] == "published"
    assert _shown(client, "/a") == 200


def test_private_item_pages_are_not_shown_to_visitors(client, session):
    sid = _sid()
    data = _warc({"/private": b"secret"})
    _put(client, sid, data, vis="private")
    _work(session)
    assert _shown(client, "/private") == 404
    assert _sync(client, sid, 2, "publish", "public")["state"] == "published"
    assert _shown(client, "/private") == 200
    _sync(client, sid, 3, "publish", "private")
    assert _shown(client, "/private") == 404


def test_an_older_message_never_undoes_a_newer_one(client, session):
    sid = _sid()
    _put(client, sid, _warc({"/old": b"x"}))
    _work(session)
    assert _sync(client, sid, 5, "withdraw")["state"] == "withdrawn"
    # A publish from before the withdrawal, arriving late, changes nothing.
    assert _sync(client, sid, 4, "publish")["state"] == "withdrawn"
    assert _shown(client, "/old") == 404


def test_a_late_upload_after_forget_is_refused(client, session):
    sid = _sid()
    assert _sync(client, sid, 3, "forget")["state"] == "gone"
    r = _put(client, sid, _warc({"/late": b"x"}), gen=2)
    assert r.status_code == 409
    r = _put(client, sid, _warc({"/late": b"x"}), gen=3)
    assert r.status_code == 410


def test_withdrawn_while_waiting_is_never_indexed(client, session):
    sid = _sid()
    _put(client, sid, _warc({"/wait": b"x"}))
    _sync(client, sid, 2, "withdraw")
    _work(session)
    assert session.query(Capture).filter(Capture.source_id == sid).count() == 0
    assert _shown(client, "/wait") == 404


def test_withdrawn_during_indexing_writes_nothing(client, session, monkeypatch):
    sid = _sid()
    _put(client, sid, _warc({f"/p{i}": b"x%d" % i for i in range(5)}))
    real = sources.ingest_warc

    def withdrawn_meanwhile(s, path, **kw):
        from ia_foss_web.session import get_sessionmaker

        with get_sessionmaker()() as other:
            sources.sync(other, [{"id": sid, "generation": 2, "desired": "withdraw", "visibility": "public"}])
        return real(s, path, **{**kw, "commit_every": 1})

    monkeypatch.setattr(sources, "ingest_warc", withdrawn_meanwhile)
    _work(session)
    session.expire_all()
    assert session.query(Capture).filter(Capture.source_id == sid).count() == 0
    assert session.get(Source, sid).state == "withdrawn"
    assert _shown(client, "/p1") == 404


def test_unconfirmed_pages_go_out_of_view(client, session, monkeypatch):
    sid = _sid()
    _put(client, sid, _warc({"/lease": b"x"}))
    _work(session)
    assert _shown(client, "/lease") == 200
    monkeypatch.setattr(settings, "source_lease_seconds", -1)
    _sync(client, sid, 2, "publish")  # confirmed, but with a lease already over
    sources.sweep(session)
    assert _shown(client, "/lease") == 404
    monkeypatch.setattr(settings, "source_lease_seconds", 600)
    assert _sync(client, sid, 3, "publish")["state"] == "published"
    assert _shown(client, "/lease") == 200


def test_one_stream_gzip_is_rewritten_per_record_and_replays(client, session):
    sid = _sid()
    data = _warc({"/one": b"first", "/two": b"second"}, one_stream=True)
    r = _put(client, sid, data)
    assert r.status_code == 200, r.text
    _work(session)
    assert _shown(client, "/one") == 200
    assert client.get(f"/web/20260304050607id_/{HOST}/two").content == b"second"


def test_not_a_warc_is_refused(client, session):
    sid = _sid()
    r = _put(client, sid, b"this is not a warc at all, just some text")
    assert r.status_code == 400
    assert _sync(client, sid, 1)["state"] == "missing"


def test_wrong_digest_or_length_is_refused(client):
    sid = _sid()
    data = _warc({"/d": b"x"})
    r = client.put(
        f"/internal/sources/{sid}/file?generation=1&visibility=public",
        content=data,
        headers={"x-sha256": "0" * 64, "content-length": str(len(data))},
    )
    assert r.status_code == 400


def test_same_bytes_in_two_items_share_the_file_not_the_pages(client, session, store_dir):
    data = _warc({"/shared": b"same"})
    a, b = _sid(), _sid()
    _put(client, a, data)
    _put(client, b, data)
    _work(session)
    sa, sb = session.get(Source, a), session.get(Source, b)
    session.refresh(sa)
    session.refresh(sb)
    assert sa.storage_object_id == sb.storage_object_id
    assert session.query(Capture).filter(Capture.source_id == a).count() == 1
    assert session.query(Capture).filter(Capture.source_id == b).count() == 1

    _sync(client, a, 2, "forget")
    sources.sweep(session)  # this session read a's row before: the sweep must not act on that copy
    session.expire_all()
    assert session.query(Capture).filter(Capture.source_id == a).count() == 0
    key = session.get(StorageObject, sb.storage_object_id).storage_key
    assert (Path(store_dir) / key).is_file()  # still b's
    assert _shown(client, "/shared") == 200

    _sync(client, b, 2, "forget")
    sources.sweep(session)
    session.expire_all()
    assert not (Path(store_dir) / key).exists()
    assert _shown(client, "/shared") == 404


def test_record_ids_from_an_upload_do_not_hide_other_captures(client, session):
    """A file reusing another file's WARC-Record-IDs gets its own rows; withdrawing it leaves the
    other file's pages alone."""
    data = _warc({"/ids": b"x"})
    a, b = _sid(), _sid()
    _put(client, a, data)
    _work(session)
    rid = session.query(Capture.warc_record_id).filter(Capture.source_id == a).scalar()
    _put(client, b, data)  # identical bytes: identical record ids
    _work(session)
    assert session.query(Capture).filter(Capture.source_id == b, Capture.warc_record_id == rid).count() == 1
    _sync(client, b, 2, "withdraw")
    assert _shown(client, "/ids") == 200  # a's capture still shown


def test_records_without_date_or_web_address_are_left_out(client, session):
    sid = _sid()
    buf = io.BytesIO()
    w = WARCWriter(buf, gzip=True)
    http = StatusAndHeaders("200 OK", [("Content-Type", "text/plain")], protocol="HTTP/1.1")
    good = w.create_warc_record(
        f"https://{HOST}/ok",
        "response",
        payload=io.BytesIO(b"ok"),
        http_headers=http,
        warc_headers_dict={"WARC-Date": "2026-03-04T05:06:07Z"},
    )
    w.write_record(good)
    odd = w.create_warc_record(
        "ftp://elsewhere.test/x",
        "response",
        payload=io.BytesIO(b"no"),
        http_headers=http,
        warc_headers_dict={"WARC-Date": "2026-03-04T05:06:07Z"},
    )
    w.write_record(odd)
    bad = w.create_warc_record(
        f"https://{HOST}/baddate",
        "response",
        payload=io.BytesIO(b"no"),
        http_headers=http,
        warc_headers_dict={"WARC-Date": "2026-02-31T00:00:00Z"},
    )
    w.write_record(bad)
    _put(client, sid, buf.getvalue())
    _work(session)
    row = session.get(Source, sid)
    session.refresh(row)
    assert row.state == "published"
    assert row.stats["captures_written"] == 1 and row.stats["not_web"] == 1 and row.stats["bad_dates"] == 1


def test_internal_token_is_required_when_set(client, monkeypatch):
    monkeypatch.setattr(settings, "internal_token", "s3cret-token")
    sid = _sid()
    data = _warc({"/t": b"x"})
    assert _put(client, sid, data).status_code == 401
    assert client.post("/internal/sources/sync", json={"rows": []}).status_code == 401
    assert _put(client, sid, data, token="s3cret-token").status_code == 200


def test_bad_rows_are_answered_not_applied(client):
    r = client.post(
        "/internal/sources/sync",
        json={
            "rows": [
                {"id": "../x", "generation": 1, "desired": "publish", "visibility": "public"},
                {"id": _sid(), "generation": "1", "desired": "publish", "visibility": "public"},
            ]
        },
    )
    assert [x.get("error") for x in r.json()["rows"]] == ["bad row", "bad row"]


def test_urlkey_of_uploaded_capture(client, session):
    sid = _sid()
    _put(client, sid, _warc({"/k": b"x"}))
    _work(session)
    cap = session.query(Capture).filter(Capture.source_id == sid).one()
    assert cap.urlkey == surt(f"https://{HOST}/k") and cap.source == "import_warc"
    assert cap.source_record_ref == "item-x/site.warc.gz"


def test_no_place_to_keep_files_is_answered_and_leaves_nothing_half_done(client, monkeypatch):
    monkeypatch.setattr(settings, "warc_store_dir", None)
    sid = _sid()
    r = _put(client, sid, _warc({"/nowhere": b"x"}))
    assert r.status_code == 503 and "no place" in r.json()["error"]
    assert _sync(client, sid, 1)["state"] == "missing"  # asked for again, not stuck "receiving"


def test_a_send_that_broke_off_is_taken_over(client, session):
    sid = _sid()
    data = _warc({"/again": b"x"})
    from ia_foss_web.session import get_sessionmaker

    with get_sessionmaker()() as other:  # a send began, and its sender went away
        sources.begin_receive(
            other, sid, 1, {"sha256": hashlib.sha256(data).hexdigest(), "visibility": "public"}
        )
    assert _sync(client, sid, 1)["state"] == "receiving"
    assert _put(client, sid, data).status_code == 200
    _work(session)
    assert _shown(client, "/again") == 200


def _wacz(members: dict[str, bytes]) -> bytes:
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        for name, data in members.items():
            zf.writestr(name, data)
    return buf.getvalue()


def test_a_wacz_is_taken_as_it_is(client, session):
    """What browser capture tools make: a zip with the WARC files under archive/."""
    plain = io.BytesIO()
    w = WARCWriter(plain, gzip=False)
    http = StatusAndHeaders("200 OK", [("Content-Type", "text/html")], protocol="HTTP/1.1")
    w.write_record(
        w.create_warc_record(
            f"https://{HOST}/plain",
            "response",
            payload=io.BytesIO(b"plain page"),
            http_headers=http,
            warc_headers_dict={"WARC-Date": "2026-03-04T05:06:07Z"},
        )
    )
    data = _wacz(
        {
            "datapackage.json": b"{}",
            "pages/pages.jsonl": b"{}\n",
            "archive/data.warc.gz": _warc({"/gz": b"gz page"}),
            "archive/more.warc": plain.getvalue(),
        }
    )
    sid = _sid()
    r = _put(client, sid, data)
    assert r.status_code == 200, r.text
    _work(session)
    row = session.get(Source, sid)
    session.refresh(row)
    assert row.stats["captures_written"] == 2
    assert client.get(f"/web/20260304050607id_/{HOST}/gz").content == b"gz page"
    assert client.get(f"/web/20260304050607id_/{HOST}/plain").content == b"plain page"
    # The import page links to the site the pages are from.
    assert client.get(f"/internal/sources/{sid}/sites").json() == {"sites": [{"host": HOST, "pages": 2}]}


def test_a_zip_without_warc_files_is_refused(client):
    r = _put(client, _sid(), _wacz({"datapackage.json": b"{}", "readme.txt": b"hello"}))
    assert r.status_code == 400 and "no WARC" in r.json()["error"]
    r = _put(client, _sid(), b"PK\x03\x04 not really a zip")
    assert r.status_code == 400


def _add_own(client, data: bytes, name: str = "capture.wacz", vis: str = "public"):
    return client.put(
        f"/internal/web-files?filename={name}&visibility={vis}",
        content=data,
        headers={"content-length": str(len(data))},
    )


def test_a_file_added_straight_to_the_wayback_stays_shown_until_removed(client, session, monkeypatch):
    """From the import page: no item behind it, so nothing has to confirm it, and it is listed."""
    data = _wacz({"datapackage.json": b"{}", "archive/data.warc.gz": _warc({"/own": b"own page"})})
    r = _add_own(client, data)
    assert r.status_code == 200, r.text
    sid = r.json()["id"]
    assert sid.startswith("file-")
    _work(session)
    assert _shown(client, "/own") == 200
    listed = client.get("/internal/web-files").json()["files"]
    assert listed[0]["id"] == sid and listed[0]["filename"] == "capture.wacz"
    assert listed[0]["state"] == "published" and listed[0]["pages"] == 1
    assert listed[0]["sites"] == [{"host": HOST, "pages": 1}]

    # Long past any lease: still shown (only files from items need confirming).
    monkeypatch.setattr(sources, "_now", lambda: _dt.datetime.now(_dt.UTC) + _dt.timedelta(days=30))
    sources.sweep(session)
    assert _shown(client, "/own") == 200

    assert client.delete(f"/internal/web-files/{sid}").status_code == 200
    assert _shown(client, "/own") == 404
    assert client.get("/internal/web-files").json()["files"] == []
    sources.sweep(session)
    session.expire_all()
    assert session.query(Capture).filter(Capture.source_id == sid).count() == 0
    assert client.delete(f"/internal/web-files/{sid}").status_code == 404


def test_own_files_cannot_be_reached_through_the_items_side(client):
    sid = _add_own(client, _warc({"/x": b"x"}), name="a.warc.gz").json()["id"]
    r = client.post(
        "/internal/sources/sync",
        json={"rows": [{"id": sid, "generation": 9, "desired": "forget", "visibility": "public"}]},
    )
    assert r.json()["rows"][0].get("error") == "bad row"
    assert _put(client, sid, b"x").status_code == 400
    # And an item's file cannot be removed from the import page.
    assert client.delete(f"/internal/web-files/{_sid()}").status_code == 404


def test_an_own_file_that_is_not_a_warc_is_refused_and_not_listed(client):
    r = _add_own(client, b"just some text", name="notes.warc")
    assert r.status_code == 400
    assert all(f["filename"] != "notes.warc" for f in client.get("/internal/web-files").json()["files"])


def _bomb(size: int) -> bytes:
    """A gzip file that is tiny but unpacks to ``size`` zero bytes."""
    return gzip.compress(b"\0" * size, 9)


def test_a_file_that_unpacks_to_too_much_is_refused(client, monkeypatch):
    monkeypatch.setattr(sources, "_EXPAND_FLOOR", 0)
    monkeypatch.setattr(settings, "upload_max_expansion", 10)
    data = _bomb(5_000_000)
    assert len(data) * 10 < 5_000_000
    r = _put(client, _sid(), data)
    assert r.status_code == 413 and "unpacks to more" in r.json()["error"]
    # The same inside a WACZ, counted over all its WARC files together.
    inner = _bomb(5_000_000)
    r = _add_own(client, _wacz({"archive/a.warc.gz": inner}))
    assert r.status_code == 413
    # And an overall cap, whatever the ratio.
    monkeypatch.setattr(settings, "upload_max_expansion", 1000)
    monkeypatch.setattr(settings, "upload_max_expanded_bytes", 1_000_000)
    assert _put(client, _sid(), data).status_code == 413


def test_an_ordinary_file_is_within_the_limits(client, session, monkeypatch):
    monkeypatch.setattr(sources, "_EXPAND_FLOOR", 0)
    monkeypatch.setattr(settings, "upload_max_expansion", 100)
    data = _warc({"/a": b"a" * 2000, "/b": b"b" * 2000})
    path = Path(settings.warc_store_dir) / "probe.warc.gz"
    path.write_bytes(data)
    assert sources._check_expansion(path, 10**9) == len(gzip.decompress(data))
    sid = _sid()
    assert _put(client, sid, data).status_code == 200
    _work(session)
    assert _shown(client, "/a") == 200


def test_a_file_with_too_many_records_is_refused_with_a_reason(client, session, monkeypatch):
    monkeypatch.setattr(settings, "upload_max_records", 2)
    sid = _sid()
    assert _put(client, sid, _warc({"/r1": b"1", "/r2": b"2", "/r3": b"3"})).status_code == 200
    _work(session)
    row = session.get(Source, sid)
    session.refresh(row)
    assert row.state == "failed"
    assert "more than 2 records" in row.note
    assert session.query(Capture).filter(Capture.source_id == sid).count() == 0
    assert _shown(client, "/r1") == 404


def test_files_from_the_import_page_need_the_internal_token_when_set(client, monkeypatch):
    monkeypatch.setattr(settings, "internal_token", "s3cret-token")
    data = _warc({"/tok": b"x"})
    assert _add_own(client, data).status_code == 401
    assert client.get("/internal/web-files").status_code == 401
    assert client.delete("/internal/web-files/file-01abcdefghjkmnpqrst").status_code == 401
    assert client.get(f"/internal/sources/{_sid()}/sites").status_code == 401
    ok = client.put(
        "/internal/web-files?filename=a.warc.gz&visibility=public",
        content=data,
        headers={"content-length": str(len(data)), "x-ia-internal-token": "s3cret-token"},
    )
    assert ok.status_code == 200, ok.text
    sid = ok.json()["id"]
    auth = {"x-ia-internal-token": "s3cret-token"}
    assert client.get("/internal/web-files", headers=auth).status_code == 200
    assert client.delete(f"/internal/web-files/{sid}", headers=auth).status_code == 200
