"""DB-backed acceptance tests for ingest → index → CDX query (CONTRACT §2–§4).

Ingests ``fixtures/synth/synthetic.warc.gz`` into a live Postgres test DB and
asserts the ``/cdx/search/cdx`` projection matches the committed
``synthetic.cdxj`` golden and honours matchType / range / collapse / filter /
output / visibility semantics. Covers README criteria 6 (nearest-timestamp data
present) & 7 (CDX query), plus the private-exclusion rule (D16′).

Requires ``IA_FOSS_WEB_DATABASE_URL`` → a ``*_test`` database (see conftest).
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ia_foss_web.app import app
from ia_foss_web.cdx import CdxQuery, format_json, run_cdx
from ia_foss_web.config import settings
from ia_foss_web.models import Capture

pytestmark = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)

FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "synth"
CDXJ = FIXTURE_DIR / "synthetic.cdxj"
BASE = "https://example-archive.test"
ALL_FL = (
    "urlkey", "timestamp", "original", "mimetype",
    "statuscode", "digest", "length", "offset", "filename",
)


def _golden() -> dict[tuple[str, str], dict]:
    out: dict[tuple[str, str], dict] = {}
    for line in CDXJ.read_text().splitlines():
        if not line.strip():
            continue
        uk, ts, rest = line.split(" ", 2)
        out[(uk, ts)] = json.loads(rest)
    return out


# --- criterion 7: CDX query matches the golden projection ---------------------

def test_prefix_returns_all_seven_and_matches_golden(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/*", fl=ALL_FL))
    assert len(rows) == 7
    golden = _golden()
    for r in rows:
        g = golden[(r["urlkey"], r["timestamp"])]
        assert r["digest"] == g["digest"].split(":", 1)[1]  # bare base32, no sha1:
        assert r["length"] == g["length"]  # compressed WARC record size (§4)
        assert r["offset"] == g["offset"]
        assert r["original"] == g["url"]
        assert r["mimetype"] == g["mime"]
        assert r["statuscode"] == g.get("status", "-")
        assert r["filename"] == g["filename"]


def test_digest_is_bare_base32(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/"))
    assert rows
    for r in rows:
        assert not r["digest"].startswith("sha1:")
        assert r["digest"].isalnum() and r["digest"].isupper()


def test_ordering_ascending(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/*"))
    keys = [(r["urlkey"], r["timestamp"]) for r in rows]
    assert keys == sorted(keys)


# --- matchType: exact / prefix / host / domain --------------------------------

def test_exact_match_returns_two_rows(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/", match_type="exact"))
    assert len(rows) == 2
    assert {r["timestamp"] for r in rows} == {"20260102030405", "20260304050607"}


def test_exact_single_path(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/page2.html", match_type="exact"))
    assert len(rows) == 1
    assert rows[0]["urlkey"] == "test,example-archive)/page2.html"


@pytest.mark.parametrize(
    "q",
    [
        CdxQuery(url=f"{BASE}/*"),  # prefix via shorthand
        CdxQuery(url=f"{BASE}/", match_type="prefix"),
        CdxQuery(url=f"{BASE}/", match_type="host"),
        CdxQuery(url=f"{BASE}/", match_type="domain"),
        CdxQuery(url="*.example-archive.test"),  # domain via shorthand
    ],
)
def test_matchtypes_cover_all_seven(ingested, session, q):
    assert len(run_cdx(session, q)) == 7


def test_domain_excludes_other_hosts(ingested, session):
    assert run_cdx(session, CdxQuery(url="*.other-site.test")) == []


# --- from / to windowing (padded 1–14 digits, §1) -----------------------------

def test_from_to_window_selects_revisit_only(ingested, session):
    rows = run_cdx(
        session,
        CdxQuery(url=f"{BASE}/", match_type="exact", from_ts="20260201", to_ts="20260401"),
    )
    assert [r["timestamp"] for r in rows] == ["20260304050607"]


def test_from_to_year_padding_covers_both(ingested, session):
    rows = run_cdx(
        session, CdxQuery(url=f"{BASE}/", match_type="exact", from_ts="2026", to_ts="2026")
    )
    assert len(rows) == 2


def test_to_before_first_capture_is_empty(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/", match_type="exact", to_ts="20250101"))
    assert rows == []


# --- collapse (adjacent-row) --------------------------------------------------

def test_collapse_urlkey_dedups_adjacent(ingested, session):
    # `/` appears twice adjacently (T1 + revisit) → collapses to one.
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/*", collapse=("urlkey",)))
    assert len(rows) == 6
    assert len({r["urlkey"] for r in rows}) == 6


def test_collapse_timestamp_prefix(ingested, session):
    # collapse=timestamp:6 (year+month): T1=202601, T2=202603 are distinct → 2 rows.
    rows = run_cdx(
        session, CdxQuery(url=f"{BASE}/", match_type="exact", collapse=("timestamp:6",))
    )
    assert len(rows) == 2


# --- filter (field:regex, ! negation) -----------------------------------------

def test_filter_statuscode(ingested, session):
    assert len(run_cdx(session, CdxQuery(url=f"{BASE}/*", filters=("statuscode:200",)))) == 4
    assert len(run_cdx(session, CdxQuery(url=f"{BASE}/*", filters=("!statuscode:200",)))) == 3


def test_filter_mimetype_regex(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/*", filters=("mimetype:text/.*",)))
    assert {r["mimetype"] for r in rows} <= {"text/html", "text/css"}


# --- limit / offset -----------------------------------------------------------

def test_limit_positive_and_negative(ingested, session):
    assert len(run_cdx(session, CdxQuery(url=f"{BASE}/*", limit=3))) == 3
    last = run_cdx(session, CdxQuery(url=f"{BASE}/*", limit=-1))
    allrows = run_cdx(session, CdxQuery(url=f"{BASE}/*"))
    assert len(last) == 1 and last[0]["urlkey"] == allrows[-1]["urlkey"]


def test_offset(ingested, session):
    allrows = run_cdx(session, CdxQuery(url=f"{BASE}/*"))
    assert run_cdx(session, CdxQuery(url=f"{BASE}/*", offset=2))[0] == allrows[2]


# --- fl selection / reordering ------------------------------------------------

def test_fl_reorders(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/", fl=("digest", "timestamp")))
    # run_cdx always projects all fields; fl affects only the serialized output.
    out = format_json(rows, ("digest", "timestamp"))
    assert out[0] == ["digest", "timestamp"]


# --- revisit projection (§4: mimetype warc/revisit, statuscode "-") -----------

def test_revisit_projection(ingested, session):
    rows = run_cdx(session, CdxQuery(url=f"{BASE}/", match_type="exact"))
    rev = next(r for r in rows if r["timestamp"] == "20260304050607")
    assert rev["mimetype"] == "warc/revisit"
    assert rev["statuscode"] == "-"
    # revisit reuses the original payload's digest (dedup closure, §2)
    orig = next(r for r in rows if r["timestamp"] == "20260102030405")
    assert rev["digest"] == orig["digest"]


# --- visibility: private excluded from anonymous CDX entirely (§4, D16′) -------

def test_private_capture_absent_from_anon_cdx(ingested, session):
    cap = (
        session.query(Capture)
        .filter(Capture.urlkey == "test,example-archive)/page2.html")
        .one()
    )
    original = cap.visibility
    cap.visibility = "private"
    session.commit()
    try:
        rows = run_cdx(session, CdxQuery(url=f"{BASE}/*"), anonymous=True)
        assert len(rows) == 6
        assert all(r["urlkey"] != "test,example-archive)/page2.html" for r in rows)
        # exact query for the private URL is empty for anon
        assert run_cdx(session, CdxQuery(url=f"{BASE}/page2.html", match_type="exact")) == []
    finally:
        cap.visibility = original
        session.commit()


# --- output shapes (text vs json) via the HTTP surface ------------------------

def test_endpoint_text_output(ingested):
    with TestClient(app) as client:
        r = client.get("/cdx/search/cdx", params={"url": f"{BASE}/"})
        assert r.status_code == 200
        lines = [ln for ln in r.text.splitlines() if ln]
        assert len(lines) == 2
        first = lines[0].split(" ")
        assert first[0] == "test,example-archive)/"
        assert first[5] == "QQ3IES3HQ7NDD7SVLMD6ATO4XFM34AHQ"  # bare base32 digest


def test_endpoint_json_output_header_then_rows(ingested):
    with TestClient(app) as client:
        r = client.get("/cdx/search/cdx", params={"url": f"{BASE}/", "output": "json"})
        assert r.status_code == 200
        data = r.json()
        assert data[0] == list(
            ("urlkey", "timestamp", "original", "mimetype", "statuscode", "digest", "length")
        )
        assert len(data) == 3  # header + 2 rows


def test_endpoint_alias_and_empty(ingested):
    with TestClient(app) as client:
        assert client.get("/web/cdx/search/cdx", params={"url": f"{BASE}/"}).status_code == 200
        # honest empty result for a never-captured host (not a JSON error envelope)
        r = client.get("/cdx/search/cdx", params={"url": "never-seen.test", "output": "json"})
        assert r.status_code == 200 and r.json() == []


def test_endpoint_fl_and_filter(ingested):
    with TestClient(app) as client:
        r = client.get(
            "/cdx/search/cdx",
            params={"url": f"{BASE}/*", "fl": "timestamp,statuscode", "filter": "statuscode:200"},
        )
        lines = [ln for ln in r.text.splitlines() if ln]
        assert len(lines) == 4
        for ln in lines:
            parts = ln.split(" ")
            assert len(parts) == 2 and parts[1] == "200"
