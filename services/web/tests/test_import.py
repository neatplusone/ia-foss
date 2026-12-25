"""Smoke test: the package imports and the FastAPI app starts.

No DB access — this proves the scaffold wires together (models register on the
metadata, the app object builds, routes exist). Business logic is later phases.
"""

from __future__ import annotations

from fastapi.testclient import TestClient


def test_package_imports() -> None:
    import ia_foss_web
    import ia_foss_web.app as app_module
    import ia_foss_web.models as models

    assert ia_foss_web.__version__
    assert app_module.app is not None

    # Every CONTRACT §3 table is registered on the shared metadata, all in `web`.
    from ia_foss_web.db import Base

    tables = set(Base.metadata.tables)
    expected = {
        "web.payload",
        "web.storage_object",
        "web.collection",
        "web.capture",
        "web.exclusion",
        "web.watchlist",
        "web.backfill_checkpoint",
        "web.import_job",
    }
    assert expected <= tables, tables
    assert models.Capture.__tablename__ == "capture"


def test_app_starts_and_healthz() -> None:
    from ia_foss_web.app import app

    with TestClient(app) as client:
        resp = client.get("/healthz")
        assert resp.status_code == 200
        assert resp.json()["status"] == "ok"


def test_cdx_stub_empty() -> None:
    from ia_foss_web.app import app

    with TestClient(app) as client:
        # Default (text) output: empty body.
        assert client.get("/cdx/search/cdx", params={"url": "example.com"}).status_code == 200
        # JSON output: empty array-of-arrays.
        r = client.get("/cdx/search/cdx", params={"url": "example.com", "output": "json"})
        assert r.status_code == 200
        assert r.json() == []
        # Alias route exists.
        assert client.get("/web/cdx/search/cdx", params={"url": "example.com"}).status_code == 200
