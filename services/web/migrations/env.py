"""Alembic environment for the WEB engine.

Target metadata = the ORM models in ``ia_foss_web.models``. The version table
lives in the ``web`` schema (``version_table_schema="web"``) so the engine's
migration history is isolated from other schemas in a shared Postgres (D13′).
"""

from __future__ import annotations

from logging.config import fileConfig

from alembic import context
from sqlalchemy import engine_from_config, pool, text

# `models` is imported for its side effect: every table registers on Base.metadata.
import ia_foss_web.models  # noqa: F401
from ia_foss_web.config import settings
from ia_foss_web.db import WEB_SCHEMA, Base

config = context.config

# Inject the DSN from app settings (env-driven) over the ini placeholder.
config.set_main_option("sqlalchemy.url", settings.database_url)

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    context.configure(
        url=config.get_main_option("sqlalchemy.url"),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        version_table_schema=WEB_SCHEMA,
        include_schemas=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    with connectable.connect() as connection:
        # Bootstrap: Alembic creates its version table in ``version_table_schema``
        # *before* running the migration that creates that schema, so the schema
        # must exist first or ``_ensure_version_table`` fails. The initial
        # migration also issues ``CREATE SCHEMA IF NOT EXISTS`` (idempotent).
        connection.execute(text(f'CREATE SCHEMA IF NOT EXISTS "{WEB_SCHEMA}"'))
        connection.commit()

        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            version_table_schema=WEB_SCHEMA,
            include_schemas=True,
        )
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
