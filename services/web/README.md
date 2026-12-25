# ia-foss-web — WEB engine (Wayback clone control/index API)

Python service for the IA-FOSS **WEB engine**. It owns the Postgres `web` schema
(captures, payloads, storage segments, web-collections, exclusions, watchlists,
checkpoints, import jobs) and exposes the control/index surface — `/cdx/search/cdx`
and, later, `/web/*` replay routing.

This is a **separate, independently deployable service** from the ITEMS
(TypeScript) engine. It **never reads ITEMS tables**; the two engines talk only
over versioned HTTP (CONTRACT §0, D13′). A WEB-only deploy must authorize
requests without the ITEMS DB.

> Status: the CDX index API, WARC ingest and web.archive.org backfill are implemented;
> replay itself is served by pywb (below). See `docs/CONTRACT.md` §3 (data model) and
> §4 (CDX wire shape).

## pywb runs as a SEPARATE process

Replay is served by **pywb**, which is **WSGI/gevent, not ASGI** (D15). It runs
as its **own process**, not inside this FastAPI/ASGI app, and is therefore **not**
a dependency of this package — do not `import pywb` here. This service provides
the control plane and the live index (Postgres `web.capture`, D16′) that pywb
reads against; the two are wired at deploy time.

## Layout

```
ia_foss_web/
  __init__.py      package + version
  config.py        pydantic-settings (env prefix IA_FOSS_WEB_)
  db.py            DeclarativeBase + metadata (naming convention)
  models.py        SQLAlchemy 2.0 models for web.* (CONTRACT §3)
  app.py           FastAPI app: GET /healthz, STUB GET /cdx/search/cdx (+ /web/ alias)
migrations/        Alembic (version_table_schema="web")
  env.py
  versions/0001_initial.py   creates schema `web` + all tables
tests/test_import.py         imports the package, asserts the app starts
alembic.ini
pyproject.toml     package `ia-foss-web`, Python 3.13
```

## Data model (CONTRACT §3, four identities / D14′)

- **`web.payload`** — content-addressed blob, keyed by **hex SHA-256**, carrying
  `sha1_b32` (compat lookup) + `length`. A payload digest **cannot** identify a
  capture; dedup keeps every capture row.
- **`web.capture`** — the capture locator, identified by `capture_id` (ULID).
  References a payload/segment but is not identified by them. CDX is a
  *projection* of this (CONTRACT §4).
- **`web.storage_object`** — immutable WARC segment (whole-object integrity).
- **`web.collection`, `web.exclusion`, `web.watchlist`, `web.backfill_checkpoint`,
  `web.import_job`** — collections, darkening rules (D27: URL vs content-wide
  exclusion are distinct), crawl watchlists, backfill/import cursors.

## Develop

```sh
python3 -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'
ruff check .
pytest -q
# Migrations (needs a reachable Postgres via IA_FOSS_WEB_DATABASE_URL):
# alembic upgrade head
```

The DB URL is read from `IA_FOSS_WEB_DATABASE_URL` (see `config.py`); `alembic.ini`
holds only a placeholder, overridden by `migrations/env.py` at runtime.
