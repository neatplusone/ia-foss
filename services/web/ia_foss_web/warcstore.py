"""Storage access for archived WARC segments (CONTRACT §3).

A ``WarcStore`` reads an exact byte range of a stored WARC segment, located by the
``web.capture`` index (``storage_key`` + ``warc_offset`` + ``warc_record_length``). This is
the seam replay reads through; an S3 adapter is a future drop-in behind the same
ranged-read method, so no caller changes when storage moves off local disk.

``LocalFsWarcStore`` resolves ``storage_key`` as a path **relative to a configured root**,
with a traversal guard (absolute paths, ``..``, and anything escaping the root are rejected)
— storage_key is attacker-influenced only via ingest of operator-provided WARCs, but the
guard keeps a crafted key from reading arbitrary files.
"""

from __future__ import annotations

import json
import os
import sys
import time
from collections.abc import Iterator
from pathlib import Path, PurePosixPath
from typing import Any, Protocol, runtime_checkable


class WarcStoreError(Exception):
    """A storage read could not be satisfied (missing/short/forbidden key)."""


CHUNK = 1024 * 1024


_NETWORK_ERRORS = frozenset({
    "EndpointConnectionError", "ConnectTimeoutError", "ReadTimeoutError", "ConnectionClosedError",
    "ConnectionError", "ConnectionResetError", "TimeoutError", "ProxyConnectionError",
    "ResponseStreamingError", "IncompleteReadError", "ProtocolError", "ShortRead",
})


class ShortRead(Exception):
    """The storage ended a range before all of it came."""


def storage_failure(op: str, exc: BaseException) -> dict:
    """What a failed call to the bucket says, in the fields the items service logs (its
    storageFailure.ts): ``status`` is the HTTP status the storage answered, or None when it did not
    answer; ``outage`` is True when trying again later may work (5xx, timeout, network)."""
    # boto3's upload_file wraps the storage's answer (S3UploadFailedError): look down the chain.
    chain: list[BaseException] = []
    seen: BaseException | None = exc
    while seen is not None and len(chain) < 8:
        chain.append(seen)
        seen = seen.__cause__ or seen.__context__
    answered = next((e for e in chain if isinstance(getattr(e, "response", None), dict)), None)
    response = getattr(answered, "response", None) or {}
    status = (response.get("ResponseMetadata") or {}).get("HTTPStatusCode")
    code = (response.get("Error") or {}).get("Code") or type(answered or exc).__name__
    network = any(type(e).__name__ in _NETWORK_ERRORS for e in chain)
    status = int(status) if status else None
    outage = network or (status is not None and status >= 500)
    return {"op": op, "status": status, "code": str(code), "outage": outage}


def log_storage_failure(op: str, exc: BaseException) -> None:
    """One JSON line per failed call to the bucket, the same as the items service writes, so one
    log rule finds both: {"level":50,"event":"storage_failure","op":…,"status":…,"code":…}."""
    line = {"level": 50, "time": int(time.time() * 1000), "event": "storage_failure",
            **storage_failure(op, exc), "service": "web-engine", "msg": "storage call failed"}
    print(json.dumps(line), file=sys.stderr, flush=True)


def _safe_key(storage_key: str) -> PurePosixPath:
    """A storage key is a relative path with no parent steps; anything else is refused."""
    key = (storage_key or "").strip()
    if not key:
        raise WarcStoreError("empty storage_key")
    pp = PurePosixPath(key)
    if pp.is_absolute() or key.startswith(("/", "\\")) or ".." in pp.parts or "\x00" in key:
        raise WarcStoreError(f"unsafe storage_key: {storage_key!r}")
    return pp


@runtime_checkable
class WarcStore(Protocol):
    #: True when the store IS the local directory files are written to (nothing to upload, and the
    #: written file must stay). False when the directory is only a staging area.
    keeps_local: bool

    def read_record(self, storage_key: str, offset: int, length: int) -> bytes:
        """Return exactly ``length`` bytes of ``storage_key`` starting at ``offset``."""
        ...

    def iter_range(self, storage_key: str, offset: int, length: int) -> Iterator[bytes]:
        """Yield exactly ``length`` bytes from ``offset`` in chunks (for large records)."""
        ...

    def size(self, storage_key: str) -> int:
        """Size of the stored object in bytes."""
        ...

    def put_file(self, path: Path, storage_key: str | None = None) -> None:
        """Make the finished file at ``path`` durable under ``storage_key`` (default: its name)."""
        ...

    def exists(self, storage_key: str) -> bool:
        """Whether an object is stored under ``storage_key``."""
        ...

    def delete(self, storage_key: str) -> None:
        """Remove the stored object; a missing one is not an error."""
        ...


class LocalFsWarcStore:
    """Read WARC segments from files under ``root`` (storage_key = relative path)."""

    def __init__(self, root: str | os.PathLike[str]) -> None:
        self._root = Path(root).resolve()

    @property
    def root(self) -> Path:
        return self._root

    keeps_local = True

    def _safe_path(self, storage_key: str) -> Path:
        pp = _safe_key(storage_key)
        full = (self._root / Path(*pp.parts)).resolve()
        # Final containment check (defends against symlinks / normalization surprises).
        if full != self._root and self._root not in full.parents:
            raise WarcStoreError(f"storage_key escapes store root: {storage_key!r}")
        return full

    def size(self, storage_key: str) -> int:
        try:
            return self._safe_path(storage_key).stat().st_size
        except FileNotFoundError as exc:
            raise WarcStoreError(f"segment not found: {storage_key!r}") from exc

    def iter_range(self, storage_key: str, offset: int, length: int) -> Iterator[bytes]:
        if offset < 0 or length < 0:
            raise WarcStoreError(f"negative range offset={offset} length={length}")
        path = self._safe_path(storage_key)
        try:
            fh = open(path, "rb")  # noqa: SIM115 — closed by the generator below
        except FileNotFoundError as exc:
            raise WarcStoreError(f"segment not found: {storage_key!r}") from exc

        def chunks() -> Iterator[bytes]:
            with fh:
                fh.seek(offset)
                left = length
                while left > 0:
                    data = fh.read(min(CHUNK, left))
                    if not data:
                        raise WarcStoreError(f"short read for {storage_key!r}@{offset}")
                    left -= len(data)
                    yield data

        return chunks()

    def put_file(self, path: Path, storage_key: str | None = None) -> None:
        # Files are written straight into the root, so a finished file is already stored.
        self._safe_path(storage_key or Path(path).name)

    def exists(self, storage_key: str) -> bool:
        return self._safe_path(storage_key).is_file()

    def delete(self, storage_key: str) -> None:
        self._safe_path(storage_key).unlink(missing_ok=True)

    def read_record(self, storage_key: str, offset: int, length: int) -> bytes:
        if offset < 0 or length < 0:
            raise WarcStoreError(f"negative range offset={offset} length={length}")
        path = self._safe_path(storage_key)
        try:
            with open(path, "rb") as fh:
                fh.seek(offset)
                data = fh.read(length)
        except FileNotFoundError as exc:
            raise WarcStoreError(f"segment not found: {storage_key!r}") from exc
        except OSError as exc:  # pragma: no cover - unexpected IO error
            raise WarcStoreError(f"read failed for {storage_key!r}: {exc}") from exc
        if len(data) != length:
            raise WarcStoreError(
                f"short read for {storage_key!r}@{offset}: wanted {length}, got {len(data)}"
            )
        return data


class S3WarcStore:
    """WARC segments in an S3-compatible bucket, under ``prefix`` (default ``warc/``).

    Files are still written to a local directory first (a capture is indexed from the finished
    file); ``put_file`` then copies it to the bucket and the caller removes the local copy. The
    bucket may be the one item files use: the prefix keeps the two apart.
    """

    keeps_local = False

    def __init__(self, bucket: str, *, prefix: str = "warc/", client: Any = None, **client_args: Any) -> None:
        if not bucket:
            raise WarcStoreError("no S3 bucket configured for the WARC store")
        self._bucket = bucket
        self._prefix = prefix.strip("/") + "/" if prefix.strip("/") else ""
        if client is None:
            import boto3  # imported here so local-disk deployments never need it loaded
            from botocore.config import Config

            path_style = client_args.pop("force_path_style", True)
            client = boto3.client(
                "s3",
                config=Config(
                    s3={"addressing_style": "path" if path_style else "auto"},
                    retries={"max_attempts": 4, "mode": "standard"},
                    connect_timeout=10,
                    read_timeout=60,
                ),
                **client_args,
            )
        self._s3 = client

    def _key(self, storage_key: str) -> str:
        return self._prefix + _safe_key(storage_key).as_posix()

    def _fail(self, what: str, storage_key: str, exc: Exception) -> WarcStoreError:
        code = getattr(exc, "response", {}).get("Error", {}).get("Code", "")
        if code in ("NoSuchKey", "404", "NotFound"):
            return WarcStoreError(f"segment not found: {storage_key!r}")
        log_storage_failure(what, exc)
        return WarcStoreError(f"{what} failed for {storage_key!r}: {exc}")

    def size(self, storage_key: str) -> int:
        try:
            return int(self._s3.head_object(Bucket=self._bucket, Key=self._key(storage_key))["ContentLength"])
        except WarcStoreError:
            raise
        except Exception as exc:  # noqa: BLE001 — every client failure becomes a store error
            raise self._fail("size", storage_key, exc) from exc

    def exists(self, storage_key: str) -> bool:
        try:
            self.size(storage_key)
        except WarcStoreError as exc:
            if "not found" in str(exc):
                return False
            raise
        return True

    def iter_range(self, storage_key: str, offset: int, length: int) -> Iterator[bytes]:
        if offset < 0 or length < 0:
            raise WarcStoreError(f"negative range offset={offset} length={length}")
        if length == 0:
            return iter(())
        key = self._key(storage_key)
        try:
            body = self._s3.get_object(
                Bucket=self._bucket, Key=key, Range=f"bytes={offset}-{offset + length - 1}"
            )["Body"]
        except Exception as exc:  # noqa: BLE001
            raise self._fail("read", storage_key, exc) from exc

        def chunks() -> Iterator[bytes]:
            left = length
            try:
                while left > 0:
                    try:
                        data = body.read(min(CHUNK, left))
                    except Exception as exc:  # noqa: BLE001 — a dropped transfer is a store error
                        raise self._fail("read", storage_key, exc) from exc
                    if not data:
                        log_storage_failure("read", ShortRead())
                        raise WarcStoreError(f"short read for {storage_key!r}@{offset}")
                    left -= len(data)
                    yield data
            finally:
                body.close()

        return chunks()

    def read_record(self, storage_key: str, offset: int, length: int) -> bytes:
        data = b"".join(self.iter_range(storage_key, offset, length))
        if len(data) != length:
            raise WarcStoreError(
                f"short read for {storage_key!r}@{offset}: wanted {length}, got {len(data)}"
            )
        return data

    def put_file(self, path: Path, storage_key: str | None = None) -> None:
        name = storage_key or Path(path).name
        try:
            self._s3.upload_file(str(path), self._bucket, self._key(name))
        except WarcStoreError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise self._fail("upload", name, exc) from exc

    def delete(self, storage_key: str) -> None:
        try:
            self._s3.delete_object(Bucket=self._bucket, Key=self._key(storage_key))
        except WarcStoreError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise self._fail("delete", storage_key, exc) from exc


_store: WarcStore | None = None
_store_for: tuple | None = None


def store_from_settings() -> WarcStore | None:
    """The process-wide store the configuration asks for (None when nothing is configured)."""
    global _store, _store_for
    from .config import settings

    # Rebuilt when the configuration it was built from changes (tests do that between cases).
    wanted = (settings.warc_backend, settings.warc_store_dir, settings.s3_bucket, settings.s3_endpoint)
    if _store is not None and _store_for == wanted:
        return _store
    _store, _store_for = None, wanted
    if settings.warc_backend == "s3":
        _store = S3WarcStore(
            settings.s3_bucket or "",
            prefix=settings.warc_s3_prefix,
            endpoint_url=settings.s3_endpoint or None,
            region_name=settings.s3_region or None,
            aws_access_key_id=settings.s3_access_key_id or None,
            aws_secret_access_key=settings.s3_secret_access_key or None,
            force_path_style=settings.s3_force_path_style,
        )
    elif settings.warc_store_dir:
        _store = LocalFsWarcStore(settings.warc_store_dir)
    return _store


def main(argv: list[str] | None = None) -> int:
    """Copy this archive's WARC files from the local directory to the bucket (for switching to S3).

    ``python -m ia_foss_web.warcstore`` lists what would be copied; ``--apply`` copies. Nothing
    local is deleted and nothing in the bucket is overwritten. Safe to run again. Exit status 1
    means the bucket is NOT a complete copy yet (a file is missing locally, differs from what the
    archive recorded, or the bucket holds something else under its name).
    """
    import argparse
    import hashlib

    from .config import settings
    from .models import StorageObject
    from .session import get_sessionmaker

    parser = argparse.ArgumentParser(prog="ia_foss_web.warcstore", description=main.__doc__)
    parser.add_argument("--apply", action="store_true", help="copy (default: only list)")
    args = parser.parse_args(argv)
    if settings.warc_backend != "s3" or not settings.warc_store_dir:
        print("error: set IA_WARC_BACKEND=s3 (with the S3_* settings) and the WARC directory")
        return 2
    store = store_from_settings()
    assert isinstance(store, S3WarcStore)
    local = LocalFsWarcStore(settings.warc_store_dir)

    def digest(chunks: Iterator[bytes]) -> str:
        h = hashlib.sha256()
        for chunk in chunks:
            h.update(chunk)
        return h.hexdigest()

    # Every file the archive's index refers to — whatever it is called — not a filename pattern.
    with get_sessionmaker()() as session:
        wanted = (
            session.query(StorageObject.storage_key, StorageObject.object_sha256, StorageObject.size)
            .filter(StorageObject.status == "published")
            .order_by(StorageObject.storage_key)
            .all()
        )
    copied = present = problems = 0
    for key, sha256, size in wanted:
        try:
            if store.exists(key):
                # Already there: it must be the recorded file, byte for byte.
                if digest(store.iter_range(key, 0, store.size(key))) == sha256:
                    present += 1
                else:
                    problems += 1
                    print(f"CONFLICT  {key}: the bucket holds different content; not overwritten")
                continue
            if not local.exists(key):
                problems += 1
                print(f"MISSING   {key}: not in {settings.warc_store_dir}")
                continue
            if digest(local.iter_range(key, 0, local.size(key))) != sha256:
                problems += 1
                print(f"DAMAGED   {key}: the local file differs from what the archive recorded")
                continue
            print(("copy      " if args.apply else "would copy  ") + f"{key}  {size:,} bytes")
            if args.apply:
                store.put_file(local._safe_path(key), key)
            copied += 1
        except WarcStoreError as exc:
            problems += 1
            print(f"ERROR     {key}: {exc}")
    print(
        f"{copied} file(s) {'copied' if args.apply else 'to copy'}, {present} already in the bucket, "
        f"{problems} problem(s)"
    )
    return 1 if problems or (copied and not args.apply) else 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
