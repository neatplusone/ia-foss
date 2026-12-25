# syntax=docker/dockerfile:1.7
# -----------------------------------------------------------------------------
# WEB engine — CDX index / control API (FastAPI, @ia-foss WEB engine) — prod image.
#
# This is the Python ASGI service that owns the Postgres `web` schema and serves
# the public CDX projection (CONTRACT §4). Replay (rewritten content) is served by
# a SEPARATE pywb process (see docker-compose.prod.yml) and is NOT in this image.
#
# Build context is services/web (self-contained: pyproject.toml + package). In
# docker-compose.prod.yml:  build.context: ../../services/web
# Ignore file: services/web/.dockerignore
# -----------------------------------------------------------------------------
FROM python:3.13-slim AS build
ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
# Build venv so the final stage copies a clean, self-contained interpreter env.
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
WORKDIR /src
# Dependencies come ONLY from requirements.lock (exact versions, every file hash-checked): a release
# published upstream cannot reach this image until the lock is updated on purpose. Then the project
# itself, with --no-deps so pip cannot pull anything the lock does not name.
COPY requirements.lock ./
# psycopg[binary] ships its own libpq wheel, so no system libpq build deps needed.
RUN pip install --require-hashes --no-deps -r requirements.lock
COPY pyproject.toml README.md ./
COPY ia_foss_web ./ia_foss_web
RUN pip install --no-deps --no-build-isolation . && pip check

# --- runtime: slim, non-root --------------------------------------------------
FROM python:3.13-slim AS runtime
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/opt/venv/bin:$PATH"
# The WEB engine listens on 8081 (matches IA_WEB_BASE_URL default in .env.example).
ENV IA_FOSS_WEB_PORT=8081
RUN useradd --create-home --uid 10001 appuser \
    # The WARC store. Imports write here as appuser; a NEW named volume mounted at this path takes
    # this ownership (an existing root-owned volume needs a one-off chown to 10001).
    && mkdir -p /data/warc && chown appuser:appuser /data/warc
COPY --from=build /opt/venv /opt/venv
USER appuser
WORKDIR /home/appuser
EXPOSE 8081
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=5 \
  CMD python -c "import os,urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:%s/healthz' % os.environ.get('IA_FOSS_WEB_PORT','8081')); sys.exit(0)" || exit 1
# Single uvicorn worker is the dev shape; scale with replicas/gunicorn-uvicorn-workers
# in production. The app runs validate_public_origins() at import (fails closed in
# public mode — see deploy/README.md "Public mode & the WEB engine").
CMD ["sh", "-c", "exec uvicorn ia_foss_web.app:app --host 0.0.0.0 --port ${IA_FOSS_WEB_PORT:-8081}"]

# --- migrate: one-shot Alembic migration runner (web schema) ------------------
# alembic + the ORM ship in the venv, but the slim runtime omits alembic.ini and
# the versions dir, so the migration runner is a separate target off `build` that
# copies them in. env.py injects the DSN from IA_FOSS_WEB_DATABASE_URL and imports
# only ia_foss_web.config/models (never app), so this never triggers the public-
# origin boot check. Referenced by the `migrate-web` one-shot service (build.target:
# migrate) in docker-compose.prod.yml; it gates web-engine on a clean exit 0.
FROM build AS migrate
COPY alembic.ini ./
COPY migrations ./migrations
CMD ["alembic", "upgrade", "head"]
