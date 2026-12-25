# Replay via pywb — collection layout & wiring

How the pywb 2.11.0 WSGI process (the REPLAY origin) replays our captures **from Postgres +
the WARC store**, with no second index and no re-crawl. This covers replay slices A-S1 → A-S3
(`docs/design/replay.md` §A.3). The split-origin frame shell + banner (A-S4/A-S5) and the Caddy
edge CSP (A-S6) are separate slices; private/unlisted replay is **deferred to v2** (addendum R1 —
v1 replay is PUBLIC-ONLY).

Verified against pywb 2.11.0 on 2026-11-13. The commands below assume a virtualenv with pywb installed
(and, for the end-to-end proof, the web engine's own virtualenv) is active.

---

## The two collection shapes

### 1. Throwaway native collection (A-S1 — spike only, NOT production)

`wb-manager` builds pywb's own on-disk collection; pywb auto-indexes the WARC into a local CDXJ.
Used only to prove the toolchain — it duplicates Postgres and bypasses our authz, so it is **never**
the production path (D16′).

```
cd <workdir>
wb-manager init synthetic
wb-manager add synthetic fixtures/synth/synthetic.warc.gz
wayback -p 8090       # background it; kill only your PID
```

Layout it creates (the `archive/` holds the WARC, `indexes/` the pywb-native CDXJ):

```
collections/synthetic/
  archive/synthetic.warc.gz
  indexes/index.cdxj          # <- the second index D16′ forbids in production
  static/  templates/
```

Smoke: `GET /synthetic/20260102030405mp_/https://example-archive.test/` → 200 rewritten HTML
(wombat head-insert present); `GET /synthetic/20260102030405/https://example-archive.test/` →
the framed top-frame with `<iframe id="replay_iframe">`.

### 2. The production `web` collection (A-S3 — Postgres-backed, no second index)

`deploy/compose/pywb-config.yaml`:

```yaml
autoindex: false                 # D16′: Postgres web.capture is the ONLY live index
collections:
  web:
    index: cdxj+http://web-engine:8081/internal/cdx   # RemoteIndexSource over our CDX
    archive_paths: file:///data/warc/                 # PrefixResolver over the shared WARC store
```

There is **no** `collections/web/` directory and **no** pywb CDXJ. The index is a live HTTP query
against the WEB engine; the bytes are range-read straight from the shared `warc:/data/warc` volume
(mounted read-only into the pywb container, `docker-compose.prod.yml`).

```
browser ──► Caddy (REPLAY origin, host-pinned CSP) ──► pywb /web/{ts}mp_/{url}
                                                          │  index lookup
                                                          ├─► GET web-engine:8081/internal/cdx?url&closest  (Postgres web.capture)
                                                          │  byte range-read
                                                          └─► file:///data/warc/{filename} @ offset,length   (WarcStore volume)
```

---

## The internal CDX feed (`/internal/cdx`, A-S2)

`services/web/ia_foss_web/app.py` (`internal_cdx`) + `cdx.py` (`run_internal_cdx`, `format_cdxj`).

- **Internal / backend-only.** Reachable only on the backend network (`web-engine:8081`); the Caddy
  edge routes no public hostname to it. It must never be on the public ingress.
- **Public-only, binding R1.** pywb is anonymous public ingress, so this applies the **same** filter
  as anonymous `/cdx` — `published` + `visibility='public'` — **plus** a `published`-storage-object
  join (`run_cdx(..., require_published_storage=True)`), all **before** nearest selection /
  pagination on every lookup. Private/unlisted/unpublished captures are invisible here. It does
  **not** use `anonymous=False`.
- **Wire shape.** CDXJ (`urlkey timestamp {json}`) — the same shape as `fixtures/synth/synthetic.cdxj`
  and auto-detected by pywb's `CDXObject`. Always includes `offset` + `filename` (pywb needs them to
  range-read). `status` omitted for `warc/revisit` rows (CONTRACT §4).
- **Nearest.** pywb appends `&closest=<ts>` (and `&limit=100`); we return a true-epoch-distance
  window (`cdx._closest_window`, reusing `replay._ts14_to_epoch`) re-sorted ascending, and pywb
  re-ranks with its own `cdx_sort_closest`. Ties break toward the earlier capture (matches
  `replay.resolve_capture`).
- **Byte-resolver safety (R1).** pywb's `PrefixResolver` is a naive `prefix + filename` concat with
  no guard of its own, and it `glob.glob()`s the result when the path holds a glob char. So we emit
  `filename` only when it matches a **strict allowlist** (`cdx._safe_warc_filename`:
  `^[A-Za-z0-9][A-Za-z0-9._-]*$`) — rejecting (never rewriting) path separators, `..`, NUL,
  whitespace, a leading dot/dash, and every glob metacharacter (`*` `[` `]` `?`). Without the
  glob exclusion a crafted/garbled published `storage_key` like `*private.warc.gz` could
  glob-match a *different* WARC and have our offset/length address private/unpublished bytes,
  bypassing the SQL published-storage filter.
  - *Accepted residual (not fixed here):* a valid basename could be a **symlink** in the WARC root
    pointing outside it. pywb opens the file through its own resolver, so a resolved-path /
    symlink-containment check can't be added cheaply at this boundary — it belongs with the future
    custom byte resolver (OF-3, when storage moves to S3/Garage). Threat model accepts it: the WARC
    volume is written only by our ingest (content-addressed names, never symlinks) and is mounted
    **read-only** into pywb, so exploiting it already requires store-write compromise.

How pywb resolves a **revisit** (e.g. `/` @ T2): it loads the revisit record (its own
`filename/offset/length` from our CDX), reads `WARC-Refers-To-Target-URI`/`-Date`, then issues a
second `/internal/cdx?url=&closest=` query and filters locally (`!mime:warc/revisit` + `digest:`) to
find the original — whose payload it range-reads. Both lookups go through the public-only filter.

---

## Reproduce the end-to-end proof (A-S3)

Run the web engine and pywb on free ports, both backgrounded, and kill only your own PIDs afterwards. Port 8080 is usually taken in dev, so pywb runs on 8090 and the engine on 8081.

```bash
# 1. seed a *_test DB with the fixture (collection slug "web")
IA_FOSS_WEB_DATABASE_URL=postgresql+psycopg://web:web@127.0.0.1:5432/ia_foss_test \
  python -m ia_foss_web.ingest fixtures/synth/synthetic.warc.gz --collection web

# 2. web engine (serves /internal/cdx)
IA_FOSS_WEB_DATABASE_URL=postgresql+psycopg://web:web@127.0.0.1:5432/ia_foss_test \
  uvicorn ia_foss_web.app:app --host 127.0.0.1 --port 8081 &

# 3. pywb with a spike config whose archive_paths points at the fixture dir and index at :8081
#    (collections.web.index: cdxj+http://127.0.0.1:8081/internal/cdx
#     collections.web.archive_paths: file:///path/to/ia-foss/fixtures/synth/)
wayback -p 8090 &

# 4. the five cases (all 200/301/404 sourced from Postgres + WarcStore):
curl -s http://127.0.0.1:8090/web/20260102030405mp_/https://example-archive.test/            # exact        -> 200
curl -s http://127.0.0.1:8090/web/20260201000000mp_/https://example-archive.test/            # nearest      -> T1
curl -s http://127.0.0.1:8090/web/20260304050607mp_/https://example-archive.test/            # revisit      -> T1 payload
curl -s -D- -o/dev/null http://127.0.0.1:8090/web/20260102030405mp_/https://example-archive.test/old.html     # redirect -> 301 (Location rewritten)
curl -s http://127.0.0.1:8090/web/20260102030405mp_/https://example-archive.test/missing.html # captured 404 -> 404 + body
```

Private check: set one capture to `visibility='private'` in `web.capture`; it immediately
disappears from `/internal/cdx` and replays as a 404 (pywb never learns its filename/offset).

Tests: `services/web/tests/test_internal_cdx.py` (run with `IA_FOSS_WEB_DATABASE_URL` → a `*_test`
DB) covers the CDXJ shape, the public-only / published-storage / exclusion filters, the nearest
ordering, and the filename guard.
