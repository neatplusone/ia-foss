"""source — WARC files kept in items whose pages are shown (CONTRACT §11.1); capture.source_id

Revision ID: 0006_sources
Revises: 0005_save_jobs
Create Date: 2026-11-28
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0006_sources"
down_revision: str | None = "0005_save_jobs"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "web"


def upgrade() -> None:
    op.create_table(
        "source",
        sa.Column("id", sa.String(length=40), primary_key=True),
        sa.Column("generation", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("state", sa.String(length=16), nullable=False, server_default="receiving"),
        sa.Column("desired", sa.String(length=16), nullable=False, server_default="publish"),
        sa.Column("visibility", sa.String(length=16), nullable=False, server_default="private"),
        sa.Column(
            "storage_object_id",
            sa.String(length=26),
            sa.ForeignKey(f"{SCHEMA}.storage_object.id"),
        ),
        sa.Column("item_identifier", sa.String(length=100)),
        sa.Column("filename", sa.Text()),
        sa.Column("sha256", sa.String(length=64)),
        sa.Column("stats", postgresql.JSONB(astext_type=sa.Text())),
        sa.Column("note", sa.Text()),
        sa.Column("tries", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        sa.Column("worker_until", sa.DateTime(timezone=True)),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(
            "state IN ('receiving', 'stored', 'indexing', 'ready', 'published', 'withdrawn', 'failed')",
            name="source_state",
        ),
        sa.CheckConstraint(
            "visibility IN ('public', 'unlisted', 'private')", name="source_visibility"
        ),
        schema=SCHEMA,
    )
    op.create_index("ix_source_state", "source", ["state"], schema=SCHEMA)
    op.add_column(
        "capture",
        sa.Column(
            "source_id",
            sa.String(length=40),
            sa.ForeignKey(f"{SCHEMA}.source.id", ondelete="CASCADE"),
        ),
        schema=SCHEMA,
    )
    op.create_index("ix_capture_source_id", "capture", ["source_id"], schema=SCHEMA)


def downgrade() -> None:
    op.drop_index("ix_capture_source_id", table_name="capture", schema=SCHEMA)
    op.drop_column("capture", "source_id", schema=SCHEMA)
    op.drop_index("ix_source_state", table_name="source", schema=SCHEMA)
    op.drop_table("source", schema=SCHEMA)
