"""Shared test fixtures: a live Postgres `web` schema + the ingested synthetic WARC.

These DB-backed tests require a reachable Postgres pointed at a **dedicated test
database** via ``IA_FOSS_WEB_DATABASE_URL`` (its name must end in ``_test`` — a
safety guard so the suite never resets a real database). Run inside the
``ia-foss`` container; see the service README / the builder report for the exact
command. If no test DB is configured, the DB-backed tests are skipped so the
pure-fixture golden test can still run in isolation.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from ia_foss_web import models  # noqa: F401  (registers tables on Base.metadata)
from ia_foss_web.config import settings
from ia_foss_web.db import Base
from ia_foss_web.ingest import ingest_warc
from ia_foss_web.session import get_engine, get_sessionmaker

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures" / "synth" / "synthetic.warc.gz"

_IS_TEST_DB = settings.database_url.rstrip("/").endswith("_test")

_db_required = pytest.mark.skipif(
    not _IS_TEST_DB,
    reason=(
        "no test database configured — set IA_FOSS_WEB_DATABASE_URL to a DB whose "
        "name ends in '_test' to run the DB-backed CDX tests"
    ),
)


@pytest.fixture(scope="session", autouse=True)
def _schema() -> Iterator[None]:
    if not _IS_TEST_DB:
        yield
        return
    engine = get_engine()
    with engine.begin() as conn:
        conn.execute(text("DROP SCHEMA IF EXISTS web CASCADE"))
        conn.execute(text("CREATE SCHEMA web"))
    Base.metadata.create_all(engine)
    yield


@pytest.fixture(scope="session")
def ingested(_schema) -> bool:
    """Ingest the synthetic fixture once per session into the test DB."""
    if not _IS_TEST_DB:
        pytest.skip("no test database configured")
    with get_sessionmaker()() as session:
        ingest_warc(session, FIXTURE, collection_slug="synthetic", visibility="public")
    return True


@pytest.fixture
def session() -> Iterator[Session]:
    s = get_sessionmaker()()
    try:
        yield s
    finally:
        s.close()


# Re-exported so test modules can mark themselves DB-dependent.
db_required = _db_required


@pytest.fixture(autouse=True)
def _fresh_save_pace() -> Iterator[None]:
    """Save Page Now's pacing is per process; start every test with none recorded."""
    from ia_foss_web import savepage

    savepage._last_url.clear()
    savepage._host_times.clear()
    yield
