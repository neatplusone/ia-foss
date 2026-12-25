"""initial web schema — payload, storage_object, collection, capture, exclusion,
watchlist, backfill_checkpoint, import_job (CONTRACT §3)

Revision ID: 0001_initial
Revises:
Create Date: 2026-11-12
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0001_initial"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "web"

STORAGE_STATUS = ("open", "sealed", "published")
RECORD_TYPE = ("response", "revisit", "resource")
CAPTURE_SOURCE = ("native", "backfill", "import_warc", "import_har", "import_dir")
VISIBILITY = ("public", "unlisted", "private")
EXCLUSION_TYPE = ("surt_prefix", "surt_exact", "capture", "payload")
IMPORT_JOB_STATUS = ("queued", "running", "paused", "done", "failed", "canceled")


def _check(column: str, values: tuple[str, ...], name: str) -> sa.CheckConstraint:
    rendered = ", ".join(f"'{v}'" for v in values)
    return sa.CheckConstraint(f"{column} IN ({rendered})", name=name)


def upgrade() -> None:
    op.execute(f'CREATE SCHEMA IF NOT EXISTS "{SCHEMA}"')

    # --- web.payload (content-addressed blob; keyed by hex sha256, D14′) --------
    op.create_table(
        "payload",
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.Column("sha1_b32", sa.String(length=32), nullable=False),
        sa.Column("length", sa.BigInteger(), nullable=False),
        sa.Column("sniffed_mime", sa.String(length=255), nullable=True),
        sa.Column(
            "first_seen_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("sha256", name="pk_payload"),
        schema=SCHEMA,
    )
    op.create_index("ix_payload_sha1_b32", "payload", ["sha1_b32"], schema=SCHEMA)

    # --- web.storage_object (immutable WARC segment) ---------------------------
    op.create_table(
        "storage_object",
        sa.Column("id", sa.String(length=26), nullable=False),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column("object_sha256", sa.String(length=64), nullable=True),
        sa.Column("size", sa.BigInteger(), nullable=True),
        sa.Column("status", sa.String(length=16), server_default="open", nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("sealed_at", sa.DateTime(timezone=True), nullable=True),
        _check("status", STORAGE_STATUS, "status"),
        sa.PrimaryKeyConstraint("id", name="pk_storage_object"),
        schema=SCHEMA,
    )

    # --- web.collection --------------------------------------------------------
    op.create_table(
        "collection",
        sa.Column("id", sa.String(length=26), nullable=False),
        sa.Column("slug", sa.String(length=255), nullable=False),
        sa.Column("visibility", sa.String(length=16), server_default="public", nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        _check("visibility", VISIBILITY, "visibility"),
        sa.PrimaryKeyConstraint("id", name="pk_collection"),
        sa.UniqueConstraint("slug", name="uq_collection_slug"),
        schema=SCHEMA,
    )

    # --- web.capture (the capture locator; CDX is a projection, §4) ------------
    op.create_table(
        "capture",
        sa.Column("capture_id", sa.String(length=26), nullable=False),
        sa.Column("urlkey", sa.Text(), nullable=False),
        sa.Column("original_url", sa.Text(), nullable=False),
        sa.Column("timestamp", sa.String(length=14), nullable=False),
        sa.Column("orig_datetime", sa.DateTime(timezone=True), nullable=False),
        sa.Column("http_method", sa.String(length=16), server_default="GET", nullable=False),
        sa.Column("status", sa.Integer(), nullable=True),
        sa.Column("mime", sa.String(length=255), nullable=True),
        sa.Column("redirect_target", sa.Text(), nullable=True),
        sa.Column("record_type", sa.String(length=16), server_default="response", nullable=False),
        sa.Column("payload_sha256", sa.String(length=64), nullable=True),
        sa.Column("response_headers_digest", sa.String(length=80), nullable=True),
        sa.Column("warc_segment_id", sa.String(length=26), nullable=True),
        sa.Column("warc_offset", sa.BigInteger(), nullable=True),
        sa.Column("warc_record_length", sa.BigInteger(), nullable=True),
        sa.Column("warc_record_id", sa.String(length=80), nullable=True),
        sa.Column("refers_to_capture_id", sa.String(length=26), nullable=True),
        sa.Column("source", sa.String(length=16), server_default="native", nullable=False),
        sa.Column("source_record_ref", sa.Text(), nullable=True),
        sa.Column("provenance", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("web_collection_id", sa.String(length=26), nullable=False),
        sa.Column("visibility", sa.String(length=16), server_default="public", nullable=False),
        sa.Column("published", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        _check("record_type", RECORD_TYPE, "record_type"),
        _check("source", CAPTURE_SOURCE, "source"),
        _check("visibility", VISIBILITY, "visibility"),
        sa.ForeignKeyConstraint(
            ["payload_sha256"],
            [f"{SCHEMA}.payload.sha256"],
            name="fk_capture_payload_sha256_payload",
        ),
        sa.ForeignKeyConstraint(
            ["warc_segment_id"],
            [f"{SCHEMA}.storage_object.id"],
            name="fk_capture_warc_segment_id_storage_object",
        ),
        sa.ForeignKeyConstraint(
            ["refers_to_capture_id"],
            [f"{SCHEMA}.capture.capture_id"],
            name="fk_capture_refers_to_capture_id_capture",
        ),
        sa.ForeignKeyConstraint(
            ["web_collection_id"],
            [f"{SCHEMA}.collection.id"],
            name="fk_capture_web_collection_id_collection",
        ),
        sa.PrimaryKeyConstraint("capture_id", name="pk_capture"),
        schema=SCHEMA,
    )
    op.create_index(
        "ix_capture_urlkey_timestamp", "capture", ["urlkey", "timestamp"], schema=SCHEMA
    )
    op.create_index("ix_capture_payload_sha256", "capture", ["payload_sha256"], schema=SCHEMA)
    op.create_index(
        "ix_capture_web_collection_id", "capture", ["web_collection_id"], schema=SCHEMA
    )
    op.create_index("ix_capture_warc_segment_id", "capture", ["warc_segment_id"], schema=SCHEMA)

    # --- web.exclusion (D27) ---------------------------------------------------
    op.create_table(
        "exclusion",
        sa.Column("id", sa.String(length=26), nullable=False),
        sa.Column("type", sa.String(length=16), nullable=False),
        sa.Column("target", sa.Text(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("actor", sa.String(length=255), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("audit", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        _check("type", EXCLUSION_TYPE, "type"),
        sa.PrimaryKeyConstraint("id", name="pk_exclusion"),
        schema=SCHEMA,
    )

    # --- web.watchlist ---------------------------------------------------------
    op.create_table(
        "watchlist",
        sa.Column("id", sa.String(length=26), nullable=False),
        sa.Column("pattern", sa.Text(), nullable=False),
        sa.Column("scope", sa.String(length=32), nullable=True),
        sa.Column("politeness", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("owner", sa.String(length=255), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name="pk_watchlist"),
        schema=SCHEMA,
    )

    # --- web.backfill_checkpoint ----------------------------------------------
    op.create_table(
        "backfill_checkpoint",
        sa.Column("id", sa.String(length=26), nullable=False),
        sa.Column("watchlist_id", sa.String(length=26), nullable=False),
        sa.Column("urlkey", sa.Text(), nullable=True),
        sa.Column("timestamp", sa.String(length=14), nullable=True),
        sa.Column("digest", sa.String(length=32), nullable=True),
        sa.Column("run_cursor", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("lifetime_cursor", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["watchlist_id"],
            [f"{SCHEMA}.watchlist.id"],
            name="fk_backfill_checkpoint_watchlist_id_watchlist",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_backfill_checkpoint"),
        schema=SCHEMA,
    )
    op.create_index(
        "ix_backfill_checkpoint_watchlist_id",
        "backfill_checkpoint",
        ["watchlist_id"],
        schema=SCHEMA,
    )

    # --- web.import_job (+ §2.5 checkpoint) ------------------------------------
    op.create_table(
        "import_job",
        sa.Column("id", sa.String(length=26), nullable=False),
        sa.Column("source", sa.String(length=16), nullable=False),
        sa.Column("source_ref", sa.Text(), nullable=True),
        sa.Column("web_collection_id", sa.String(length=26), nullable=True),
        sa.Column("status", sa.String(length=16), server_default="queued", nullable=False),
        sa.Column("source_cursor", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("record_state", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("stats", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        _check("source", CAPTURE_SOURCE, "source"),
        _check("status", IMPORT_JOB_STATUS, "status"),
        sa.ForeignKeyConstraint(
            ["web_collection_id"],
            [f"{SCHEMA}.collection.id"],
            name="fk_import_job_web_collection_id_collection",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_import_job"),
        schema=SCHEMA,
    )


def downgrade() -> None:
    op.drop_table("import_job", schema=SCHEMA)
    op.drop_index(
        "ix_backfill_checkpoint_watchlist_id", table_name="backfill_checkpoint", schema=SCHEMA
    )
    op.drop_table("backfill_checkpoint", schema=SCHEMA)
    op.drop_table("watchlist", schema=SCHEMA)
    op.drop_table("exclusion", schema=SCHEMA)
    op.drop_index("ix_capture_warc_segment_id", table_name="capture", schema=SCHEMA)
    op.drop_index("ix_capture_web_collection_id", table_name="capture", schema=SCHEMA)
    op.drop_index("ix_capture_payload_sha256", table_name="capture", schema=SCHEMA)
    op.drop_index("ix_capture_urlkey_timestamp", table_name="capture", schema=SCHEMA)
    op.drop_table("capture", schema=SCHEMA)
    op.drop_table("collection", schema=SCHEMA)
    op.drop_table("storage_object", schema=SCHEMA)
    op.drop_index("ix_payload_sha1_b32", table_name="payload", schema=SCHEMA)
    op.drop_table("payload", schema=SCHEMA)
    op.execute(f'DROP SCHEMA IF EXISTS "{SCHEMA}"')
