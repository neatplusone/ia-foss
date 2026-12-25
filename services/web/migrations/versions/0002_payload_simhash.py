"""add payload.content_simhash — 64-bit content SimHash for the Changes compare grid

Revision ID: 0002_payload_simhash
Revises: 0001_initial
Create Date: 2026-11-14
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0002_payload_simhash"
down_revision: str | None = "0001_initial"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "web"


def upgrade() -> None:
    # 16 hex chars = a 64-bit SimHash of the payload's text; NULL for non-text payloads.
    op.add_column(
        "payload",
        sa.Column("content_simhash", sa.String(length=16), nullable=True),
        schema=SCHEMA,
    )


def downgrade() -> None:
    op.drop_column("payload", "content_simhash", schema=SCHEMA)
