"""save_job, saved_page, screenshot — Save Page Now jobs, "My web archive" and page pictures

Revision ID: 0005_save_jobs
Revises: 0004_save_log
Create Date: 2026-11-18
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0005_save_jobs"
down_revision: str | None = "0004_save_log"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "web"


def _now() -> sa.Column:
    return sa.Column(
        "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
    )


def upgrade() -> None:
    jsonb = postgresql.JSONB(astext_type=sa.Text())
    op.create_table(
        "save_job",
        sa.Column("id", sa.String(length=26), primary_key=True),
        _now(),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column("actor", sa.String(length=255), nullable=True),
        sa.Column("url", sa.String(length=2000), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("options", jsonb, nullable=False),
        sa.Column("limits", jsonb, nullable=False),
        sa.Column("pages", jsonb, nullable=False),
        sa.Column("stats", jsonb, nullable=False),
        sa.Column("not_before", sa.DateTime(timezone=True), nullable=True),
        sa.Column("served_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("deadline", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("mail_state", sa.String(length=16), nullable=True),
        sa.Column("mail_to", sa.String(length=64), nullable=True),
        sa.Column("mail_lease", sa.String(length=26), nullable=True),
        sa.Column("mail_leased_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("mail_attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("mail_note", sa.String(length=300), nullable=True),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'done', 'failed', 'canceled')",
            name="status",
        ),
        schema=SCHEMA,
    )
    op.create_index(
        "ix_save_job_status_not_before", "save_job", ["status", "not_before"], schema=SCHEMA
    )
    op.create_index(
        "ix_save_job_actor_created_at", "save_job", ["actor", "created_at"], schema=SCHEMA
    )
    op.create_index("ix_save_job_mail_state", "save_job", ["mail_state"], schema=SCHEMA)

    op.create_table(
        "saved_page",
        sa.Column("id", sa.String(length=26), primary_key=True),
        _now(),
        sa.Column("actor", sa.String(length=255), nullable=False),
        sa.Column("url", sa.String(length=2000), nullable=False),
        sa.Column("timestamp", sa.String(length=14), nullable=False),
        sa.Column("title", sa.String(length=300), nullable=True),
        sa.Column("job_id", sa.String(length=26), nullable=True),
        schema=SCHEMA,
    )
    op.create_index(
        "ix_saved_page_actor_created_at", "saved_page", ["actor", "created_at"], schema=SCHEMA
    )
    op.create_index(
        "uq_saved_page_actor_url_timestamp", "saved_page", ["actor", "timestamp", "url"],
        unique=True, schema=SCHEMA,
    )

    op.create_table(
        "screenshot",
        sa.Column("id", sa.String(length=26), primary_key=True),
        _now(),
        sa.Column("urlkey", sa.Text(), nullable=False),
        sa.Column("url", sa.Text(), nullable=False),
        sa.Column("timestamp", sa.String(length=14), nullable=False),
        sa.Column("final_url", sa.Text(), nullable=False),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column("warc_offset", sa.BigInteger(), nullable=False),
        sa.Column("warc_record_length", sa.BigInteger(), nullable=False),
        sa.Column("width", sa.Integer(), nullable=False),
        sa.Column("height", sa.Integer(), nullable=False),
        sa.Column("bytes", sa.BigInteger(), nullable=False),
        schema=SCHEMA,
    )
    op.create_index(
        "uq_screenshot_urlkey_timestamp", "screenshot", ["urlkey", "timestamp"], unique=True,
        schema=SCHEMA,
    )
    op.create_index("ix_screenshot_storage_key", "screenshot", ["storage_key"], schema=SCHEMA)


def downgrade() -> None:
    op.drop_table("screenshot", schema=SCHEMA)
    op.drop_table("saved_page", schema=SCHEMA)
    op.drop_table("save_job", schema=SCHEMA)
