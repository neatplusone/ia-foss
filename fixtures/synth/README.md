# Synthetic web-archive fixture

**Original, self-authored content** — safe to ship in this (AGPL) repo, unlike real third-party captures. Deterministic:
regenerating produces identical bytes and digests.

## Regenerate
```bash
# inside the project's dev container venv (has warcio + cdxj-indexer)
python fixtures/synth/build_fixture.py
# cdxj-indexer emits in WARC record order; a CDX index must be sorted by (urlkey, timestamp)
# for lookup, so pipe through `sort` (LC_ALL=C for stable bytewise order).
cdxj-indexer fixtures/synth/synthetic.warc.gz | LC_ALL=C sort > fixtures/synth/synthetic.cdxj
```

## Contents (`synthetic.warc.gz` + `synthetic.cdxj`)
Site origin: `https://example-archive.test`. Two capture times: `T1=20260102030405`, `T2=20260304050607`.

| URL | status | note | SHA-1 (base32, CDX form) |
|---|---|---|---|
| `/` | 200 | index.html | `QQ3IES3HQ7NDD7SVLMD6ATO4XFM34AHQ` |
| `/page2.html` | 200 | | `OIGLVTAQ4ZQM4DLFYLJO3XGISB6IU6VD` |
| `/style.css` | 200 | | `6LUDSV3BO5B3XJC7MJWIDE73CEC2MPRH` |
| `/image.png` | 200 | 2x2 PNG | `YPOLIGEJSTIABMOE2WMTMKKMRZGOL3BX` |
| `/old.html` | 301 | → `/` | — |
| `/missing.html` | 404 | captured 404 | — |
| `/` @ T2 | revisit | `warc/revisit`, same digest as `/` @ T1 | `QQ3IES3HQ7NDD7SVLMD6ATO4XFM34AHQ` |

## Acceptance criteria (what tests must prove)
Criteria 1-3, 5, and the §1 digest/SURT/ordering invariants are already enforced, independently of
replay/CDX-server code, by `services/web/tests/test_fixture_golden.py` (re-parses the WARC with `warcio`
and checks it against this committed CDX). Criteria 4, 6, 7 need engine code and land in Phase 1.

1. **Replay**: `/`, `/page2.html`, `/style.css`, `/image.png` at `T1` return 200 with the exact bytes (and the digests above). *(digests: golden test ✓; replay: Phase 1)*
2. **Redirect**: `/old.html` replays as a 301 to `/`. *(301 in index: golden test ✓)*
3. **Captured 404**: `/missing.html` replays as a 404 (it *was* captured returning 404). *(404 in index: golden test ✓)*
4. **Honest 404**: a URL never captured (e.g. `/never.html`) returns a "not in archive" 404 — distinct from case 3. *(Phase 1)*
5. **Revisit/dedup**: `/` at `T2` resolves to the `T1` payload (one stored copy, two CDX rows). *(golden test ✓)*
6. **Nearest timestamp**: a request for `/` at `20260201000000` resolves to `T1` (closer than `T2`) — by true time distance. *(Phase 1)*
7. **CDX API**: `url=https://example-archive.test/*` returns all 7 rows; `matchType=exact` on `/` returns 2 (T1 + revisit). *(Phase 1; CDX now sorted for lookup)*
8. **Checksum round-trip**: importing then exporting preserves each payload's SHA-1 and SHA-256. *(SHA-1 ↔ WARC ↔ CDX: golden test ✓)*
