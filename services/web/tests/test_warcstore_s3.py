"""S3 WARC store, the stored-before-indexed rule, and the internal byte feed pywb reads."""

from __future__ import annotations

import io
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from ia_foss_web import app as app_module
from ia_foss_web import ingest as ingest_module
from ia_foss_web import savepage, warcstore
from ia_foss_web.config import settings
from ia_foss_web.models import Capture, StorageObject
from ia_foss_web.warcstore import LocalFsWarcStore, S3WarcStore, WarcStoreError


class _NoSuchKey(Exception):
    response = {"Error": {"Code": "NoSuchKey"}}


class FakeS3:
    """The four client calls the store makes, over a dict."""

    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.fail_upload = False

    def upload_file(self, filename: str, bucket: str, key: str) -> None:
        if self.fail_upload:
            raise RuntimeError("bucket unreachable")
        self.objects[(bucket, key)] = Path(filename).read_bytes()

    def head_object(self, Bucket: str, Key: str) -> dict:  # noqa: N803 — boto3's names
        if (Bucket, Key) not in self.objects:
            raise _NoSuchKey
        return {"ContentLength": len(self.objects[(Bucket, Key)])}

    def get_object(self, Bucket: str, Key: str, Range: str) -> dict:  # noqa: N803
        if (Bucket, Key) not in self.objects:
            raise _NoSuchKey
        a, b = Range.removeprefix("bytes=").split("-")
        return {"Body": io.BytesIO(self.objects[(Bucket, Key)][int(a) : int(b) + 1])}

    def delete_object(self, Bucket: str, Key: str) -> None:  # noqa: N803
        self.objects.pop((Bucket, Key), None)


def test_s3_store_round_trip(tmp_path: Path) -> None:
    s3 = FakeS3()
    store = S3WarcStore("b", prefix="warc", client=s3)
    f = tmp_path / "a.warc.gz"
    f.write_bytes(b"0123456789")
    store.put_file(f)
    assert ("b", "warc/a.warc.gz") in s3.objects
    assert store.size("a.warc.gz") == 10
    assert store.read_record("a.warc.gz", 2, 5) == b"23456"
    assert b"".join(store.iter_range("a.warc.gz", 0, 10)) == b"0123456789"
    assert store.read_record("a.warc.gz", 3, 0) == b""
    with pytest.raises(WarcStoreError, match="short read"):
        store.read_record("a.warc.gz", 8, 5)
    with pytest.raises(WarcStoreError, match="not found"):
        store.read_record("missing.warc.gz", 0, 1)
    assert store.exists("a.warc.gz") and not store.exists("missing.warc.gz")
    store.delete("a.warc.gz")
    store.delete("a.warc.gz")  # a missing object is not an error
    assert not s3.objects


@pytest.mark.parametrize("key", ["", "/etc/passwd", "../x", "a/../../x", "\\\\host\\x"])
def test_unsafe_keys_are_refused_by_both_stores(tmp_path: Path, key: str) -> None:
    for store in (S3WarcStore("b", client=FakeS3()), LocalFsWarcStore(tmp_path)):
        with pytest.raises(WarcStoreError):
            store.read_record(key, 0, 1)
        with pytest.raises(WarcStoreError):
            store.delete(key)


def test_local_store_ranges_and_delete(tmp_path: Path) -> None:
    store = LocalFsWarcStore(tmp_path)
    f = tmp_path / "a.warc.gz"
    f.write_bytes(b"0123456789")
    store.put_file(f)  # already in place
    assert b"".join(store.iter_range("a.warc.gz", 4, 3)) == b"456"
    assert store.size("a.warc.gz") == 10
    with pytest.raises(WarcStoreError):
        b"".join(store.iter_range("a.warc.gz", 8, 5))
    assert store.exists("a.warc.gz") and not store.exists("b.warc.gz")
    store.delete("a.warc.gz")
    assert not f.exists()


@pytest.fixture
def s3_mode(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    s3 = FakeS3()
    store = S3WarcStore("bucket", client=s3)
    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(warcstore, "store_from_settings", lambda: store)
    monkeypatch.setattr(app_module, "_warc_store", store)
    return s3, tmp_path


def _fake_capture(url, fh, **_kw):
    from ia_foss_web.backfill import CdxRow, Fetched, write_warc

    body = b"<html><body>hello bucket</body></html>"
    row = CdxRow(url, "20260101120000", url, "text/html", "200", "", len(body))
    write_warc([row], lambda _r: Fetched(200, [("Content-Type", "text/html")], body), fh)
    return savepage.SaveResult(url=url, timestamp="20260101120000", status=200, final_url=url)


def test_save_goes_to_the_bucket_and_replay_bytes_come_back(session, s3_mode, monkeypatch) -> None:
    s3, staging = s3_mode
    monkeypatch.setattr(savepage, "capture", _fake_capture)
    monkeypatch.setattr(savepage, "resolve_public", lambda u, *_a, **_k: SimpleNamespace(url=u))
    savepage.save_page(session, "http://bucket-test.example/")
    session.commit()
    assert len(s3.objects) == 1
    assert list(staging.glob("*.warc.gz*")) == []  # nothing left in the staging directory
    cap = session.query(Capture).filter(Capture.original_url == "http://bucket-test.example/").one()
    obj = session.get(StorageObject, cap.warc_segment_id)
    # The internal feed serves exactly the indexed record, read from the bucket.
    client = TestClient(app_module.app)
    end = cap.warc_offset + cap.warc_record_length - 1
    res = client.get(f"/internal/warc/{obj.storage_key}", headers={"range": f"bytes={cap.warc_offset}-{end}"})
    assert res.status_code == 206
    assert len(res.content) == cap.warc_record_length
    assert res.headers["content-range"] == f"bytes {cap.warc_offset}-{end}/{obj.size}"
    assert res.content[:2] == b"\x1f\x8b"  # one gzip member = one WARC record
    whole = client.get(f"/internal/warc/{obj.storage_key}")
    assert whole.status_code == 200 and len(whole.content) == obj.size
    assert client.get("/internal/warc/nope.warc.gz").status_code == 404
    assert client.get(f"/internal/warc/{obj.storage_key}", headers={"range": "bytes=abc"}).status_code == 416
    past = client.get(f"/internal/warc/{obj.storage_key}", headers={"range": f"bytes={obj.size}-"})
    assert past.status_code == 416


def test_nothing_is_indexed_when_the_bucket_refuses_the_file(session, s3_mode, monkeypatch) -> None:
    s3, staging = s3_mode
    s3.fail_upload = True
    monkeypatch.setattr(savepage, "capture", _fake_capture)
    monkeypatch.setattr(savepage, "resolve_public", lambda u, *_a, **_k: SimpleNamespace(url=u))
    with pytest.raises(WarcStoreError):
        savepage.save_page(session, "http://bucket-down.example/")
    session.rollback()
    assert session.query(Capture).filter(Capture.original_url == "http://bucket-down.example/").count() == 0
    assert not s3.objects


def test_a_failed_index_takes_the_file_back_out_of_the_bucket(session, s3_mode, monkeypatch) -> None:
    s3, staging = s3_mode
    monkeypatch.setattr(savepage, "capture", _fake_capture)
    monkeypatch.setattr(savepage, "resolve_public", lambda u, *_a, **_k: SimpleNamespace(url=u))

    def boom(*_a, **_k):
        raise RuntimeError("index failed")

    monkeypatch.setattr(ingest_module, "ingest_warc", boom)
    with pytest.raises(RuntimeError):
        savepage.save_page(session, "http://index-fail.example/")
    assert not s3.objects
    assert list(staging.glob("*.warc.gz*")) == []


def _warc(path: Path, url: str, text: bytes) -> Path:
    from ia_foss_web.backfill import CdxRow, Fetched, write_warc

    row = CdxRow(url, "20260101120000", url, "text/html", "200", "", len(text))
    with open(path, "wb") as fh:
        write_warc([row], lambda _r: Fetched(200, [("Content-Type", "text/html")], text), fh)
    return path


def test_a_stored_file_is_never_overwritten_or_deleted_by_a_name_clash(session, s3_mode) -> None:
    s3, staging = s3_mode
    first = _warc(staging / "same-name.warc.gz", "http://clash.example/a", b"<p>first</p>")
    ingest_module.ingest_stored(session, first, collection_slug="t", remove_local=True)
    session.commit()
    kept = dict(s3.objects)
    # A different file under the same name: refused, and the stored bytes are untouched.
    second = _warc(staging / "same-name.warc.gz", "http://clash.example/b", b"<p>second, longer</p>")
    with pytest.raises(ingest_module.AlreadyStored):
        ingest_module.ingest_stored(session, second, collection_slug="t", remove_local=True)
    session.rollback()
    assert s3.objects == kept
    assert session.query(Capture).filter(Capture.original_url == "http://clash.example/b").count() == 0
    # The very same file again (a repeated import) is fine and uploads nothing new.
    again = _warc(staging / "same-name.warc.gz", "http://clash.example/a", b"<p>first</p>")
    if again.read_bytes() == next(iter(kept.values())):
        ingest_module.ingest_stored(session, again, collection_slug="t")
        assert s3.objects == kept


def test_copy_tool_copies_what_the_index_refers_to_and_reports_problems(
    session, tmp_path, monkeypatch, capsys
) -> None:
    s3 = FakeS3()
    store = S3WarcStore("bucket", client=s3)
    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(settings, "warc_backend", "local")
    # Indexed while the archive was still on local disk; one of them is an uncompressed .warc.
    for name in ("copytool-a.warc.gz", "copytool-b.warc"):
        _warc(tmp_path / name, f"http://copy.example/{name}", name.encode())
        ingest_module.ingest_stored(session, tmp_path / name, collection_slug="t")
    session.commit()
    monkeypatch.setattr(settings, "warc_backend", "s3")
    monkeypatch.setattr(warcstore, "store_from_settings", lambda: store)
    mine = lambda: {k[1] for k in s3.objects if "copytool-" in k[1]}  # noqa: E731

    assert warcstore.main([]) == 1 and not mine()  # listing only: nothing copied yet
    warcstore.main(["--apply"])
    assert mine() == {"warc/copytool-a.warc.gz", "warc/copytool-b.warc"}
    # Same name, same size, different bytes in the bucket: reported, never overwritten.
    key = ("bucket", "warc/copytool-a.warc.gz")
    s3.objects[key] = bytes(len(s3.objects[key]))
    assert warcstore.main(["--apply"]) == 1
    assert "CONFLICT  copytool-a.warc.gz" in capsys.readouterr().out
    assert s3.objects[key] == bytes(len(s3.objects[key]))
    # A file the index refers to that is in neither place.
    del s3.objects[("bucket", "warc/copytool-b.warc")]
    (tmp_path / "copytool-b.warc").unlink()
    assert warcstore.main(["--apply"]) == 1
    assert "MISSING   copytool-b.warc" in capsys.readouterr().out


def test_a_dropped_transfer_is_a_store_error() -> None:
    class Dropping:
        def read(self, _n):
            raise ConnectionError("reset")

        def close(self):
            pass

    s3 = FakeS3()
    s3.get_object = lambda **_k: {"Body": Dropping()}
    with pytest.raises(WarcStoreError, match="read failed"):
        S3WarcStore("b", client=s3).read_record("a.warc.gz", 0, 4)


def test_a_failed_bucket_call_is_one_json_line_the_items_service_writes_too(capsys) -> None:
    import json

    from botocore.exceptions import ClientError, EndpointConnectionError

    def mega(**_k):  # MEGA S4 on 2026-12-21: valid credentials, every call "500 InternalError"
        raise ClientError(
            {"Error": {"Code": "InternalError", "Message": "Cannot retrieve container credentials"},
             "ResponseMetadata": {"HTTPStatusCode": 500}},
            "HeadObject",
        )

    s3 = FakeS3()
    s3.head_object = mega
    with pytest.raises(WarcStoreError):
        S3WarcStore("b", client=s3).size("a.warc.gz")
    lines = [ln for ln in capsys.readouterr().err.splitlines() if "storage_failure" in ln]
    assert len(lines) == 1  # one line per failed call, not one per layer
    line = json.loads(lines[0])
    assert {k: line[k] for k in ("level", "event", "op", "status", "code", "outage")} == {
        "level": 50, "event": "storage_failure", "op": "size", "status": 500, "code": "InternalError",
        "outage": True,
    }

    assert warcstore.storage_failure("read", EndpointConnectionError(endpoint_url="https://s3")) == {
        "op": "read", "status": None, "code": "EndpointConnectionError", "outage": True,
    }
    denied = ClientError(
        {"Error": {"Code": "AccessDenied"}, "ResponseMetadata": {"HTTPStatusCode": 403}}, "PutObject"
    )
    assert warcstore.storage_failure("upload", denied)["outage"] is False
    # upload_file wraps the storage's answer: the line still says what it was.
    from boto3.exceptions import S3UploadFailedError

    try:
        try:
            mega()
        except ClientError as inner:
            raise S3UploadFailedError("Failed to upload") from inner
    except S3UploadFailedError as wrapped:
        assert warcstore.storage_failure("upload", wrapped) == {
            "op": "upload", "status": 500, "code": "InternalError", "outage": True,
        }
    # "Not found" is an answer, not a failure: no line.
    s3.head_object = lambda **_k: (_ for _ in ()).throw(
        ClientError({"Error": {"Code": "404"}, "ResponseMetadata": {"HTTPStatusCode": 404}}, "HeadObject")
    )
    assert S3WarcStore("b", client=s3).exists("gone.warc.gz") is False
    assert "storage_failure" not in capsys.readouterr().err
