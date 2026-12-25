"""exclusion.lifted_at / lifted_by — an exclusion is lifted, never deleted, so the record stays

Revision ID: 0003_exclusion_lifted
Revises: 0002_payload_simhash
Create Date: 2026-11-17
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0003_exclusion_lifted"
down_revision: str | None = "0002_payload_simhash"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "web"


def upgrade() -> None:
    op.add_column(
        "exclusion", sa.Column("lifted_at", sa.DateTime(timezone=True), nullable=True), schema=SCHEMA
    )
    op.add_column("exclusion", sa.Column("lifted_by", sa.String(length=255), nullable=True), schema=SCHEMA)


def downgrade() -> None:
    op.drop_column("exclusion", "lifted_by", schema=SCHEMA)
    op.drop_column("exclusion", "lifted_at", schema=SCHEMA)
