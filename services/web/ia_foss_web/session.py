"""SQLAlchemy engine + session management for the WEB engine.

The engine is created lazily from ``settings.database_url`` on first use, so
importing the package (e.g. for a unit test with no database) never opens a
connection. ``get_session`` is a FastAPI dependency yielding a short-lived
read session for the CDX projection (CONTRACT §4). Endpoints take it with
``scope="function"``: the connection goes back to the pool when the endpoint
returns, not when its response (a WARC record, say) has finished sending.
"""

from __future__ import annotations

from collections.abc import Iterator

from sqlalchemy import Engine, create_engine
from sqlalchemy.orm import Session, sessionmaker

from .config import settings

_engine: Engine | None = None
_Session: sessionmaker[Session] | None = None


def get_engine() -> Engine:
    """Return the process-wide engine, creating it on first use."""
    global _engine, _Session
    if _engine is None:
        options = {}
        if settings.database_url.startswith("postgresql"):
            options = {"pool_size": settings.db_pool_size, "max_overflow": settings.db_max_overflow}
        _engine = create_engine(settings.database_url, future=True, pool_pre_ping=True, **options)
        _Session = sessionmaker(bind=_engine, future=True, expire_on_commit=False)
    return _engine


def get_sessionmaker() -> sessionmaker[Session]:
    """Return the session factory bound to the process-wide engine."""
    if _Session is None:
        get_engine()
    assert _Session is not None
    return _Session


def reset_engine() -> None:
    """Dispose and forget the engine (used by tests that rebind the DSN)."""
    global _engine, _Session
    if _engine is not None:
        _engine.dispose()
    _engine = None
    _Session = None


def get_session() -> Iterator[Session]:
    """FastAPI dependency: yield a session, always closed afterwards."""
    factory = get_sessionmaker()
    session = factory()
    try:
        yield session
    finally:
        session.close()
