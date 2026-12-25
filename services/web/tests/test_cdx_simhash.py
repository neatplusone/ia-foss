"""DB-backed assertion that the CDX ``simhash`` field is populated at ingest (slice C1).

Ingests the synthetic fixture (via the shared ``ingested`` fixture) and checks the CDX projection:
a ``text/html`` capture carries a real 16-hex content simhash, while a binary (``image/png``)
capture carries the ``-`` placeholder. Requires a ``*_test`` DB (see conftest); skipped otherwise.
"""

from __future__ import annotations

import re

import pytest

from ia_foss_web.cdx import ALL_FIELDS, CdxQuery, run_cdx
from ia_foss_web.config import settings

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

BASE = "https://example-archive.test"
_HEX16 = re.compile(r"^[0-9a-f]{16}$")


def test_simhash_in_all_fields():
    assert "simhash" in ALL_FIELDS


def test_html_capture_has_simhash_binary_does_not(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/*", fl=ALL_FIELDS))
    by_key = {(r["urlkey"], r["timestamp"]): r for r in rows}

    html_row = by_key[("test,example-archive)/", "20260102030405")]
    assert html_row["mimetype"] == "text/html"
    assert _HEX16.match(html_row["simhash"]), f"expected 16-hex simhash, got {html_row['simhash']!r}"

    png_row = by_key[("test,example-archive)/image.png", "20260102030405")]
    assert png_row["mimetype"] == "image/png"
    assert png_row["simhash"] == "-"


def test_revisit_inherits_original_simhash(ingested, session):
    """A revisit joins the original payload, so it carries the same content simhash (§2 dedup)."""
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/", match_type="exact", fl=ALL_FIELDS))
    by_ts = {r["timestamp"]: r for r in rows}
    orig = by_ts["20260102030405"]
    revisit = by_ts["20260304050607"]
    assert _HEX16.match(orig["simhash"])
    assert revisit["simhash"] == orig["simhash"]
