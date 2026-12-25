"""save_log — who asked for which page to be saved, and what came of it

Revision ID: 0004_save_log
Revises: 0003_exclusion_lifted
Create Date: 2026-11-17
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0004_save_log"
down_revision: str | None = "0003_exclusion_lifted"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "web"


def upgrade() -> None:
    op.create_table(
        "save_log",
        sa.Column("id", sa.String(length=26), primary_key=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column("actor", sa.String(length=255), nullable=True),
        sa.Column("url", sa.String(length=2000), nullable=False),
        sa.Column("outcome", sa.Integer(), nullable=False),
        sa.Column("timestamp", sa.String(length=14), nullable=True),
        sa.Column("bytes", sa.BigInteger(), nullable=True),
        sa.Column("note", sa.String(length=300), nullable=True),
        schema=SCHEMA,
    )
    op.create_index("ix_save_log_created_at", "save_log", ["created_at"], schema=SCHEMA)
    op.create_index(
        "ix_save_log_actor_created_at", "save_log", ["actor", "created_at"], schema=SCHEMA
    )


def downgrade() -> None:
    op.drop_index("ix_save_log_actor_created_at", table_name="save_log", schema=SCHEMA)
    op.drop_index("ix_save_log_created_at", table_name="save_log", schema=SCHEMA)
    op.drop_table("save_log", schema=SCHEMA)
