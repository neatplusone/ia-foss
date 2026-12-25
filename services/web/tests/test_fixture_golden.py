"""Golden acceptance test for the synthetic web-archive fixture.

Maps to CONTRACT §10 (Phase-0.5 acceptance suite) and §1 (digest/SURT conventions).
These are the gates provable from the fixture *without* replay/CDX-server code — they
independently re-parse `fixtures/synth/synthetic.warc.gz` with `warcio` and prove it is
internally consistent with the committed `synthetic.cdxj` golden. The replay/nearest/
CDX-query gates (README criteria 4, 6, 7) need engine code and land in Phase 1.

If the repo-root fixture is not reachable (package tested in isolation), the module skips.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from pathlib import Path

import pytest
from warcio.archiveiterator import ArchiveIterator

# services/web/tests/<this> -> parents[3] == repo root
FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "synth"
WARC = FIXTURE_DIR / "synthetic.warc.gz"
CDXJ = FIXTURE_DIR / "synthetic.cdxj"

pytestmark = pytest.mark.skipif(
    not (WARC.exists() and CDXJ.exists()),
    reason=f"synthetic fixture not reachable at {FIXTURE_DIR}",
)

# CONTRACT §1: CDX digest is bare base32 SHA-1; in CDXJ it is prefixed `sha1:`.
SHA1_B32 = re.compile(r"^sha1:[A-Z2-7]{32}$")
# SURT host is comma-reversed, lowercased: example-archive.test -> test,example-archive)
SURT_PREFIX = "test,example-archive)"

# Golden digests (README table). A regenerate that changes bytes must update these on purpose.
GOLDEN_DIGEST = {
    "https://example-archive.test/": "sha1:QQ3IES3HQ7NDD7SVLMD6ATO4XFM34AHQ",
    "https://example-archive.test/page2.html": "sha1:OIGLVTAQ4ZQM4DLFYLJO3XGISB6IU6VD",
    "https://example-archive.test/style.css": "sha1:6LUDSV3BO5B3XJC7MJWIDE73CEC2MPRH",
    "https://example-archive.test/image.png": "sha1:YPOLIGEJSTIABMOE2WMTMKKMRZGOL3BX",
    "https://example-archive.test/old.html": "sha1:CUME4N77YSBIV2QMNTJOXWIZNEF2BMT7",
    "https://example-archive.test/missing.html": "sha1:5JK6AOZA2FQ2KRYYFH7HDFVRXV6GTZEX",
}


def _sha1_b32(body: bytes) -> str:
    return "sha1:" + base64.b32encode(hashlib.sha1(body).digest()).decode()


def _load_cdxj() -> list[dict]:
    rows = []
    for line in CDXJ.read_text().splitlines():
        if not line.strip():
            continue
        urlkey, ts, payload = line.split(" ", 2)
        rec = json.loads(payload)
        rec["_urlkey"] = urlkey
        rec["_ts"] = ts
        rows.append(rec)
    return rows


def _parse_warc() -> list[dict]:
    """Eagerly read records (headers + payload) WHILE the file is open — a record's
    content_stream is tied to the underlying file and is unreadable once it closes."""
    out: list[dict] = []
    with open(WARC, "rb") as f:
        for rec in ArchiveIterator(f):
            if rec.rec_type not in ("response", "revisit"):
                continue
            out.append(
                {
                    "rec_type": rec.rec_type,
                    "uri": rec.rec_headers.get_header("WARC-Target-URI"),
                    "payload_digest": rec.rec_headers.get_header("WARC-Payload-Digest"),
                    "refers_to": rec.rec_headers.get_header("WARC-Refers-To-Target-URI"),
                    "payload": rec.content_stream().read()
                    if rec.rec_type == "response"
                    else b"",
                }
            )
    return out


# --- §1 payload digest domain: WARC bytes -> digest matches committed CDX ----------

def test_warc_payload_digests_match_golden_and_cdx():
    cdx_by_url = {r["url"]: r for r in _load_cdxj() if r.get("mime") != "warc/revisit"}
    seen = 0
    for rec in _parse_warc():
        if rec["rec_type"] != "response":
            continue
        uri = rec["uri"]
        recomputed = _sha1_b32(rec["payload"])
        # independent recompute == WARC header == committed CDX == README golden
        assert recomputed == rec["payload_digest"], f"{uri}: warcio header vs recompute"
        assert recomputed == GOLDEN_DIGEST[uri], f"{uri}: golden drift"
        assert recomputed == cdx_by_url[uri]["digest"], f"{uri}: CDX mismatch"
        seen += 1
    assert seen == 6, "all six response payloads verified"


# --- §1 CDX shape invariants -------------------------------------------------------

def test_cdxj_structure_and_ordering():
    rows = _load_cdxj()
    assert len(rows) == 7, "fixture has 6 captures + 1 revisit"
    for r in rows:
        assert r["_urlkey"].startswith(SURT_PREFIX), r["_urlkey"]
        assert SHA1_B32.match(r["digest"]), r["digest"]
        assert r["length"].isdigit(), "length is a numeric string (bigint-safe)"
        assert r["_ts"].isdigit() and len(r["_ts"]) == 14
    # SURT-canonical ascending order on (urlkey, timestamp) — required for CDX lookup
    keys = [(r["_urlkey"], r["_ts"]) for r in rows]
    assert keys == sorted(keys), "CDX must be sorted by (urlkey, timestamp)"
    # every row points at a distinct, non-negative offset in the single WARC segment
    offsets = [int(r["offset"]) for r in rows]
    assert len(set(offsets)) == len(offsets) and all(o >= 0 for o in offsets)


# --- §2 revisit / dedup: two CDX rows, one stored payload --------------------------

def test_revisit_dedups_to_original_payload():
    rows = _load_cdxj()
    root = [r for r in rows if r["_urlkey"] == f"{SURT_PREFIX}/"]
    assert len(root) == 2, "`/` captured at T1 and revisited at T2"
    original = next(r for r in root if r["mime"] != "warc/revisit")
    revisit = next(r for r in root if r["mime"] == "warc/revisit")
    assert original["_ts"] == "20260102030405"
    assert revisit["_ts"] == "20260304050607"
    # same payload digest -> dedup (one stored copy, two capture rows, §2 D14')
    assert revisit["digest"] == original["digest"] == GOLDEN_DIGEST["https://example-archive.test/"]
    # WARC revisit record refers back to the original target
    revisit_rec = next(r for r in _parse_warc() if r["rec_type"] == "revisit")
    assert revisit_rec["refers_to"] == "https://example-archive.test/"


# --- README criteria 2 & 3: redirect + captured-404 are preserved in the index -----

def test_redirect_and_captured_404_present():
    by_url = {r["url"]: r for r in _load_cdxj()}
    assert by_url["https://example-archive.test/old.html"]["status"] == "301"
    # a *captured* 404 (the origin served 404) — distinct from an honest "not archived" 404
    assert by_url["https://example-archive.test/missing.html"]["status"] == "404"
