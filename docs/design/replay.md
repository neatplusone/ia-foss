# PLAN — Rewritten/framed replay (pywb WSGI) + public-mode origin enforcement

> **Development notes.** Written while the project was built, with the assistance of AI coding
> agents for planning and review. They record how this part was designed; commands assume the original
> dev container. The code and `docs/CONTRACT.md` are the current reference.

**Scope:** two workstreams for the WEB engine (`services/web/`, Python 3.13 / FastAPI).
**A.** Stand up pywb 2.11.0 as its own WSGI process for rewritten/framed replay (D15/D15′, CONTRACT §5).
**B.** Implement `config.py::validate_public_origins()` for real so `IA_MODE=public` boots the WEB engine.

Status of this doc: **planning only** (read-only investigation). No source changed, no servers started.
Authority: `docs/CONTRACT.md` §5, `docs/contract/replay-security.md`, `docs/DECISIONS.md` D15/D15′/D16′/D29/D30/D32.

---

## 0. Where we are today (confirmed by reading; cite file:line)

**Raw `id_` identity replay is done** (not independently run here, read-only):
- Route `GET /web/{head}/{tail}` in `services/web/ia_foss_web/app.py:144-212`. Only `id_`/`ir_`
  (`replay.py:44 IDENTITY_MODS`) are served; **every other modifier and bare `/web/{ts}/{url}` returns 501**
  pointing at the pywb process (`app.py:167-175`). Calendar form `*` → 404 here (`app.py:159-160`).
- Nearest-capture resolution `replay.py:150-202` (`resolve_capture`): exact ts wins, else nearest by true
  epoch distance, authz = `published` + `visibility='public'` (anon) + exclusions + **only `published` storage
  objects** (`replay.py:168-174`, CONTRACT §8.4). Revisit body resolved via `refers_to_capture_id`
  (`replay.py:275-296`), dangling revisit → 404, original on non-published segment → 404.
- Delivery follows the DOWNLOAD-origin contract: forced `attachment` + `nosniff` + inert CSP
  (`replay.py:48-55 IDENTITY_SECURITY_HEADERS`, `build_identity_headers` 340-362). Digest re-verified on read
  (`replay.py:302-308`).
- `WarcStore` seam: `warcstore.py` — `WarcStore` Protocol (`read_record(storage_key, offset, length)`), local-FS
  adapter `LocalFsWarcStore` with traversal guard (`warcstore.py:42-72`). S3 adapter is a future drop-in behind
  the same method (`warcstore.py:4-7`).
- Ingest → index: `ingest.py:213-338` (`ingest_warc`) populates `web.payload` / `web.storage_object` /
  `web.capture`; idempotent on `WARC-Record-ID`; revisit closure `_resolve_revisit` 178-208; CDX `length` =
  **compressed** record size `warc_record_length` (`ingest.py:276-277`, `models.py:157-159`).
- CDX projection: `cdx.py` — `run_cdx` (190-237) over live Postgres `web.capture`; authz+exclusions BEFORE
  filter/collapse/offset/limit (D16′, `cdx.py:205-237`). `ALL_FIELDS` includes `offset`+`filename`
  (`cdx.py:39`) and `_project` emits them when `fl` asks (`cdx.py:115-127`). Public endpoints
  `/cdx/search/cdx` + `/web/cdx/search/cdx` (`app.py:127-140`), always `anonymous=True`.
- Fixity: `fixity.py` recomputes stored payload digest through `WarcStore`, reusing replay's exact byte-domain
  and digest convention; batch report, no new digest (`fixity.py` whole file).
- Tests: `tests/test_replay.py` exercises criteria 1–9 against `fixtures/synth/synthetic.warc.gz` (DB-backed,
  needs a `*_test` DB; `conftest.py`). `test_rewritten_and_embed_are_501` (`test_replay.py:128-132`) pins the
  501 boundary that workstream A fills.

**The public-mode gap** (`config.py:53-70`): `validate_public_origins()` **unconditionally raises RuntimeError**
whenever `public_requested()` is true (`IA_MODE=public` or `IA_FOSS_WEB_PUBLIC_MODE=true`, OR semantics
`config.py:45-47`). It is called at import in `app.py:42`, so `uvicorn ia_foss_web.app:app` **cannot boot in
public mode**. The only config present today is `public_mode` + `ia_mode` (`config.py:42-43`) and
`warc_store_dir` (`config.py:34`) — there are no origin URLs in Settings yet. The committed prod stack works
around this by **deliberately NOT injecting `IA_MODE` into the `web-engine` service**
(`deploy/compose/docker-compose.prod.yml:122-141`, documented `deploy/README.md:107-124`), relying on Caddy +
the ITEMS API for the 3-origin split. That is the deviation workstream B removes.

**Deploy topology already committed** (must reconcile against):
- `deploy/compose/Caddyfile`: three distinct registrable domains over HTTPS — APP `IA_BASE_URL` → `web:3000`;
  **REPLAY `IA_REPLAY_BASE_URL` → `pywb:8080`** (host-pinned CSP on every response + strips reflected CORS,
  `Caddyfile:49-69`); DOWNLOAD `IA_DOWNLOAD_BASE_URL` → **`api:8080`** (apps/api, not the FastAPI web-engine;
  inert CSP + nosniff, `Caddyfile:76-88`).
- `deploy/compose/pywb-config.yaml`: `collections_root: collections`, `framed_replay: true`, `autoindex: true`,
  `enable_http_proxy: false`. Prod compose pins `webrecorder/pywb:2.11.0` with a `pywb-collections` volume
  (`docker-compose.prod.yml:71-79`).
- The WEB engine shares the Postgres and a `warc:/data/warc` volume (`docker-compose.prod.yml:127-141`).

**pywb capabilities confirmed in-container** (read-only inspection of the installed `pywb` package,
2.11.0, in the dev container):
- WSGI apps present: `apps/frontendapp.py` (`FrontEndApp`), `apps/warcserverapp.py`, `apps/rewriterapp.py`;
  console scripts `wayback`, `wb-manager`, `warcserver`, `cdxj-indexer`, `cdx-indexer`.
- Index sources: `warcserver/index/indexsource.py` has `FileIndexSource` (flat CDX/CDXJ), **`RemoteIndexSource`**
  (`cdx+http://`/`cdxj+http://` → queries a remote IA-shaped CDX server, templates a `load_url` via `replay_url`,
  `indexsource.py:174-230`), `RedisIndexSource`, `XmlQueryIndexSource`, `MementoIndexSource`.
- Byte location: `warcserver/resource/pathresolvers.py` — `PrefixResolver` (URL/path template + filename),
  `RedisResolver`, `PathIndexResolver`; archive reads go through warcio block loaders (file/http/s3 range reads).
- The frame shell + glue we must fork exist: `templates/frame_insert.html`, `static/wb_frame.js`.
*(Verified = read the installed source; NOT run.)*

**Fixture:** in-repo synthetic WARC `fixtures/synth/synthetic.warc.gz` + golden `synthetic.cdxj`
(`fixtures/synth/README.md`): site `https://example-archive.test`, T1=`20260102030405`, T2=`20260304050607`,
7 rows incl. 301, captured-404, and a `warc/revisit` of `/`. **Use the synthetic fixture only** (D18). The rewritten-replay
acceptance (criteria 4/6/7 already landed for id_; the §8 replay-security hooks) needs the pywb process.

---

## A. Rewritten/framed replay via a pywb WSGI process (D15)

### A.1 Goal + observable acceptance criteria
**Goal:** a browser hitting `GET {APP}/web/{ts}/{url}` gets a trusted frame-shell page (APP origin) whose
sandboxed iframe loads pywb-rewritten content from the REPLAY origin, with a working banner (date, collection,
prev/next, raw-download link, provenance for backfilled captures) and a calendar at `{APP}/web/*/{url}`. pywb is
fed by **our** index (Postgres `web.capture`, D16′) and reads bytes through **our** WARC storage — no second
index, no re-crawl.

**Acceptance (observable, against the synthetic fixture + adversarial additions):**
1. `GET {REPLAY}/web/{T1}mp_/example-archive.test/` returns the rewritten index HTML (wombat head-insert present,
   links rewritten to `{REPLAY}/web/...`), 200, exact archived text content preserved.
2. Subresources resolve on REPLAY: `/style.css` via `cs_`, `/image.png` via `im_`, `/page2.html` via `mp_`/`if_`.
3. `GET {APP}/web/{T1}/example-archive.test/` returns our frame shell (APP origin) embedding a
   `{REPLAY}/web/{T1}mp_/...` iframe with `sandbox="allow-scripts ..."` **without** `allow-same-origin`, and a
   banner showing date/collection/prev-next/raw-link.
4. Redirect `/old.html`@T1 replays as a rewritten 301 to `/` (location rewritten to a `{REPLAY}/web/...` URL).
5. Captured 404 `/missing.html` replays its archived 404 body; honest-never-captured `/never.html` → an
   in-archive "not found" (no live-web fallback — `enable_http_proxy:false`).
6. Revisit `/`@T2 renders the T1 payload.
7. Calendar `GET {APP}/web/*/example-archive.test/` lists all public captures of that URL, authz+exclusion
   filtered **before** paging (D16′), IA calendar color semantics (200=blue, 3xx=green, 4xx/5xx=red/orange).
8. Private/unlisted and excluded captures never appear in replay, calendar, or subresource loads for an anon
   session (same filter as `cdx.run_cdx` / `replay.resolve_capture`).
9. Edge headers on every REPLAY response match `replay-security.md` §4b (host-pinned CSP, CORS stripped,
   nosniff); raw `id_`/`ir_` + raw active files only on DOWNLOAD origin as `attachment`+`nosniff` (§4c).
10. The banner's `postMessage` glue validates **both** `event.origin === REPLAY_ORIGIN` **and**
    `event.source === iframe.contentWindow`, and sends with an exact `targetOrigin` (never `'*'`)
    (replay-security §5).

### A.2 Recommended approach + key decisions/trade-offs

**Recommendation (one paragraph).** Run **stock pywb 2.11.0 as a separate WSGI/gevent process** (its own
container, already wired as `pywb:8080` in the prod compose and routed by Caddy to the REPLAY origin), configured
with **one dynamic collection whose index is our live CDX server** via pywb's `RemoteIndexSource`
(`cdxj+http://web-engine:8081/internal/cdx`) and whose bytes are located by a **`PrefixResolver` pointing at the
same WARC storage the WEB engine already owns** (file:// on the shared `warc:/data/warc` volume for the local-FS
adapter; `s3://` or an internal HTTP range endpoint when storage is S3/Garage). This keeps **Postgres
`web.capture` as the single live index** (D16′ — no duplicate CDXJ, no re-indexing), reuses the finished CDX
engine, and lets pywb do all the rewriting we would otherwise reimplement. We **do not embed pywb in FastAPI**
(it is WSGI/gevent, D15/D21) and **do not fork pywb's rewriters**; we fork only two client assets
(`frame_insert.html` + `wb_frame.js`) and host the frame shell on the **APP origin** (Next.js, per
replay-security §3), so the trusted banner and the untrusted content are genuinely cross-site. All origin
hardening (CSP/CORS/nosniff) stays at the Caddy edge, which is already committed; the plan's job is to make pywb
actually resolve our captures and to supply the split-origin shell + banner.

**Key decisions / trade-offs:**

- **D-A1: Index source = our CDX API (RemoteIndexSource), NOT a pywb-native CDXJ collection.**
  - *Chosen:* add an **internal, trusted** CDX endpoint on the WEB engine (e.g. `GET /internal/cdx`) that is
    `run_cdx(..., anonymous=False)` BUT returns the fields pywb needs — `urlkey timestamp original mimetype
    statuscode digest length offset filename` (and/or a resolvable `load_url`). pywb's `RemoteIndexSource` parses
    standard CDX lines (`indexsource.py:212 CDXObject(line)`); our `cdx._project` already produces `offset` +
    `filename` on request (`cdx.py:115-127`). Bind it to localhost / the backend network only (never the public
    ingress). pywb collection config: `index: "cdxj+http://web-engine:8081/internal/cdx?url={url}&..."`,
    `archive_paths:` via a path template resolver.
  - *Why not pywb-native autoindex (the `autoindex:true` currently in `pywb-config.yaml`):* it re-derives a
    SECOND index from WARCs in a pywb collection dir, duplicating Postgres and violating D16′ ("Postgres is the
    v1 live index; flat CDXJ is export/rebuild only", CONTRACT §4). It also bypasses our authz/exclusion
    pipeline. **Turn `autoindex` off** for the production collection (keep it only for a throwaway dev smoke).
  - *Trade-off:* `RemoteIndexSource` does a per-query HTTP round-trip to the CDX API, and its nearest/`closest`
    handling appends `&limit=` + `&matchType=` (`indexsource.py:189-199`) — we must make `/internal/cdx` honor
    `closest`/nearest ordering the way pywb expects (sort by time distance), or front it with pywb's own
    aggregator `closest` sort. This is the main integration risk (slice A3). An alternative that avoids the HTTP
    hop is a small **custom pywb `BaseIndexSource` subclass** that queries Postgres directly — but that couples
    pywb to our DB schema (rejected: D13′ keeps engines behind HTTP; pywb is effectively a third party here).

- **D-A2: Byte loading = PrefixResolver over the SAME storage the WarcStore abstracts.** The CDX `filename`
  (`storage_object.storage_key`) + `offset` + compressed `length` already locate a record (that is exactly what
  `WarcStore.read_record` consumes, `warcstore.py:56-72`). pywb resolves `filename` → archive URL via a
  `PrefixResolver` template and range-reads it. For the **local-FS adapter**: mount the same `warc:/data/warc`
  volume into the pywb container and template `file:///data/warc/{filename}`. For **S3/Garage**: template
  `s3://{bucket}/{key}` (pywb/warcio s3 loader) or stand up a tiny internal HTTP range endpoint backed by
  `WarcStore` and template `http://web-engine:8081/internal/warc/{filename}`. *Decision fork for coordinator:*
  file:// now (matches committed local volume), S3 resolver when storage moves to Garage (the WarcStore S3
  adapter and the pywb resolver must point at the same object — CONTRACT §11.2 "same content-addressed object,
  never two copies").
  - *Subtlety:* our CDX `length` is the **compressed** WARC record size (`ingest.py:276`, `models.py:157-159`) —
    which is exactly what pywb's block/record loader wants for a gzipped-member range read. Good. But pywb also
    wants records to be **individually gzip-framed** (one gzip member per record) for range reads to decompress;
    confirm the WARCs we store/seal are per-record gzipped (warcio default `gzip=True` writes per-record members
    — the fixture is; native-capture/backfill WARCs must preserve this). *Slice A3 verifies this.*

- **D-A3: One pywb process, three origins, split frame shell.** pywb builds absolute replay URLs from
  `HTTP_HOST`/`X-Forwarded-Proto` (replay-security §1, `get_host_prefix`/`prepare_env`), so Caddy's per-origin
  Host header already makes pywb emit per-origin URLs **except the frame shell**. We **override
  `frame_insert.html`** so `app_prefix=https://APP/web/` (top-frame history) and
  `content_prefix=https://REPLAY/web/` (iframe src) — `ContentFrame.extract_prefix` honors split prefixes
  (replay-security §3). The shell + banner are served from the **APP origin** (Next.js route, not pywb, not
  FastAPI), because the banner runs with app trust. *Open fork:* does the APP serve the shell by (a) a Next.js
  `/web/[...slug]` route (matches D32's catch-all + single-host dev `/web` stand-in) that renders our shell HTML,
  or (b) a thin pass-through to pywb's top-frame with our forked template? Recommend (a): the shell is our UI, the
  banner is a React/islands component, and only the iframe `src` crosses to REPLAY.

- **D-A4: Banner contents + provenance.** Banner shows: capture datetime (24h, YYYY-MM-DD per user pref), the
  collection, prev/next capture (from the calendar CDX), a **raw** link to `{DOWNLOAD}/web/{ts}id_/{url}`, and,
  for `source=backfill` captures, a provenance line ("captured by web.archive.org, imported {date}") read from
  `web.capture.provenance` (JSONB, `models.py:167`) / `source` (`models.py:165`). Native `source=native`
  captures say "captured by this instance" and never claim IA provenance (D31.2). Data comes from the CDX/calendar
  JSON the shell already fetches — no new engine surface beyond the calendar endpoint.

- **D-A5: Non-goals (explicit).** No native crawling / Save-Page-Now (Phase 5). No backfill daemon (Phase 2). No
  OutbackCDX (D30 — Postgres only). No private-replay capability scheme implementation in THIS workstream beyond
  wiring the hook (the per-capture signed-capability + partitioned-cookie design is replay-security §6; building
  it is gated on the session/account subsystem, Phase 6 — see fork OF-5). No forking of pywb's rewriters; no
  COEP/Permissions-Policy final pin (open Qs in replay-security §Open).

### A.3 Build slices (each independently landable + testable)

> Each slice: files-to-touch · proof · risk. Tests run **in the dev container**, never on the host.
> "Verify" below = a command to run, not a claim.

**A-S1 — pywb process stands up against a static collection (spike-grade).**
- *Files:* `deploy/compose/pywb-config.yaml` (collection block), a dev `docker-compose.yml` pywb service parity
  with prod (note prod already pins 2.11.0; **dev compose pins 2.9.2 which is not a published tag — fix to
  2.11.0**, flagged in `docker-compose.prod.yml:72-73`). Add `services/web/replay-pywb/README.md` documenting the
  collection layout.
- *Proof:* load the synthetic WARC into a throwaway pywb collection (`wb-manager init synthetic && wb-manager add
  synthetic fixtures/synth/synthetic.warc.gz`), `wayback` serves `/{coll}/{T1}mp_/example-archive.test/` rewritten
  200 and `/{coll}/{T1}/...` framed. In the dev container (its toolchain venv):
  `wb-manager ...; wayback -p 8080`
  then `curl -s localhost:8080/...`. Background the server; kill only what you start.
- *Risk:* low — this is the known-good pywb path; it just proves the toolchain before we swap the index source.

**A-S2 — Internal CDX endpoint for pywb (`/internal/cdx`).**
- *Files:* `services/web/ia_foss_web/app.py` (new internal route, backend-only), maybe a thin
  `cdx.py` helper to project `offset`+`filename`+`load_url`. Add `tests/test_internal_cdx.py`.
- *Approach:* `run_cdx(session, q, anonymous=False)` (trusted source — per-capture authz is re-applied at replay
  time for private content, A-S7) with `fl` forced to include `offset,filename`; emit IA CDX text that pywb's
  `CDXObject` parses. Keep `published=true` + exclusions (bytes that are not published must never be range-read,
  CONTRACT §8.4 — mirror `resolve_capture`'s `StorageObject.status=='published'` guard, which `run_cdx` does NOT
  currently enforce; **add that join/filter for the internal source**). Private/unlisted rows are INCLUDED here
  (internal) but gated per-capture at A-S7 before bytes are served anonymously.
- *Proof:* `curl /internal/cdx?url=...&closest={ts}` returns rows with offset+filename; pytest asserts the shape
  and the `published`-only + exclusion filter.
- *Risk:* medium — pywb's `closest`/nearest contract (ordering, `limit`) must match; mismatch = wrong capture
  served. Mitigate by reusing `replay._ts14_to_epoch` nearest logic server-side and/or letting pywb's aggregator
  sort.

**A-S3 — Wire pywb's collection to `/internal/cdx` + PrefixResolver, read our WARC bytes.**
- *Files:* `deploy/compose/pywb-config.yaml` (collection `index: cdxj+http://web-engine:8081/internal/cdx...`,
  `archive_paths` template), compose volume so pywb sees `warc:/data/warc` (prod already mounts `warc` on
  web-engine; add it to pywb or share an object store), turn **`autoindex:false`** for this collection.
- *Proof:* with the DB seeded (ingest the fixture) and pywb pointed at `/internal/cdx`, `curl
  {pywb}/{coll}/{T1}mp_/example-archive.test/` returns the rewritten page **sourced from Postgres+WarcStore**, not
  a pywb-native index. Flip a capture to `visibility=private` → it disappears from replay.
- *Risk:* **highest in A** — the RemoteIndexSource↔our-CDX contract (closest, matchType, resumeKey) and the
  filename→bytes resolver are where replay silently misses. This is the Phase-0.5 spike replay-security §"NOT
  verified" calls out. Budget a full slice; prove exact + nearest + revisit + redirect + captured-404.

**A-S4 — Split-origin frame shell on the APP origin + forked `wb_frame.js`.**
- *Files:* `apps/web/app/web/[...slug]/` (Next.js shell route + banner island; reconciles with D32's `[...slug]`
  catch-all and the single-host `/web` stand-in), a forked `wb_frame.js` served from APP (replay-security §3,§5).
  pywb side: our `frame_insert.html` override if pywb must still render any frame (prefer APP-side shell so pywb
  only ever serves `mp_`+embeds).
- *Proof:* `GET {APP}/web/{T1}/...` returns our shell; the iframe `src` is `{REPLAY}/web/{T1}mp_/...` with the
  correct `sandbox` (no `allow-same-origin`); DOM has the banner; `history.replaceState` keeps the APP address bar
  on `{APP}/web/...` while the iframe navigates on REPLAY. Browser check via Chrome MCP in the container's proxy,
  or an automated DOM assertion.
- *Risk:* medium — split `app_prefix`/`content_prefix` "behaves correctly once shell and content are genuinely
  cross-site" is explicitly UNVERIFIED (replay-security §"NOT verified"). Needs a real cross-site browser test.

**A-S5 — Calendar view `{APP}/web/*/{url}`.**
- *Files:* `apps/web` calendar page (consumes a calendar CDX query) + possibly a WEB-engine calendar-shaped
  endpoint, or reuse `/cdx/search/cdx?url=...&output=json` + client grouping. IA color semantics by statuscode.
- *Proof:* `/web/*/example-archive.test/` lists all 7 fixture rows grouped by year/day with colors; private rows
  absent for anon. authz+exclusion applied before paging (D16′ — `run_cdx` already does this).
- *Risk:* low — pure read over the existing CDX engine.

**A-S6 — Edge headers reconciliation + DOWNLOAD-origin raw path in prod.**
- *Files:* `deploy/compose/Caddyfile` (confirm REPLAY CSP matches replay-security §4b exactly — the committed CSP
  `Caddyfile:56` is coarser than §4b's per-directive host-pinned set; **tighten to pin subresource/frame-src/
  worker-src/connect-src to REPLAY and frame-ancestors to APP**), decide the id_ owner (see OF-1).
- *Proof:* `curl -I {REPLAY}/...` shows the host-pinned CSP + no `Access-Control-Allow-*`; `curl -I
  {DOWNLOAD}/web/{ts}id_/...` shows `attachment`+`nosniff`+inert CSP; app cookies absent on REPLAY/DOWNLOAD
  requests (replay-security §8 hooks a–e).
- *Risk:* medium — CSP that is too tight breaks faithful replay (wombat needs `unsafe-eval`/`unsafe-inline`);
  needs the browser spike. Start report-only, then enforce.

**A-S7 — (hook only) private-replay authorization seam.**
- *Files:* a wrapper around pywb's warcserver read OR an auth check in `/internal/cdx` + a session-init endpoint
  on REPLAY (design in replay-security §6). **Build the hook, not the full scheme** — full per-capture signed
  capability + `HttpOnly;Partitioned` cookie is gated on Phase-6 sessions (OF-5). For v1 public, the safe default
  is: **private/unlisted captures are not replayable anonymously at all** (already true via the `visibility`
  filter), so the REPLAY path for v1 serves only public captures and the private scheme lands with sessions.
- *Proof:* an anonymous `fetch({REPLAY}/web/{ts}mp_/{private-url})` → 404/403; it never reaches the byte loader.
- *Risk:* low if we ship "public-only replay in v1" and defer private replay; high if we try to build the full
  capability scheme now without the session subsystem.

### A.4 Security section (replay is the top public-mode risk)
Threat: hostile archived JS/markup executing in the replay viewport (replay-security §0, §8). Controls this
workstream must land or preserve:
- **Cross-site isolation, not just a frame.** REPLAY + DOWNLOAD on distinct registrable domains (enforced by B);
  iframe `sandbox` with `allow-scripts` but **never `allow-same-origin`** → opaque origin (replay-security §4b,
  §8). XSS/escape-from-archived-content is *contained*, not eliminated: archived JS runs but cannot reach APP
  cookies/DOM or sibling captures.
- **Host-pinned CSP on EVERY replay response** (pywb only adds CSP on `mp_` — `rewriterapp.py:135` /
  replay-security §2,§4b,§Open; the gap is real). Pin `connect-src`/`img-src`/`script-src` to REPLAY to block
  exfiltration/beaconing (tighter than pywb's `ws:`/`wss:` default). Caddy is the enforcement point; do NOT rely
  on pywb defaults.
- **No CORS reflection.** Strip pywb's `Access-Control-Allow-Origin`+`-Credentials` (already in `Caddyfile:63-67`;
  keep it; run pywb framed/non-proxy so the reflect path is off, replay-security §4b).
- **Raw bytes = DOWNLOAD origin only**, forced `attachment`+`nosniff`+inert CSP (the FastAPI `id_` path already
  does this, `replay.py:48-55`; preserve it wherever id_ is served in prod — OF-1).
- **SSRF:** `enable_http_proxy:false` (`pywb-config.yaml:14`) + no live-web fallback → a never-captured URL is an
  in-archive 404, never a live fetch. The byte resolver must only resolve to OUR storage (file:// under the warc
  root / our bucket), never an attacker-templated URL; the WarcStore traversal guard (`warcstore.py:42-54`) is
  the model — the pywb PrefixResolver template must be a fixed prefix + validated filename.
- **Cookie/credential bleed across origins:** app session cookies are host-only, no `Domain`, so never sent to
  REPLAY/DOWNLOAD (replay-security §4a; enforced structurally by B's distinct-site rule). Archived `Set-Cookie`
  stays host-scoped to REPLAY and partitioned by top-level site.
- **postMessage:** fork `wb_frame.js` to validate `origin`+`source` and send with exact `targetOrigin`
  (replay-security §5) — pywb's `'*'` default is unsafe cross-site.
- **Acceptance hooks (make them executable gates, replay-security §8 a–e):** (a) archived `fetch`/`<img>` to a
  foreign host blocked by CSP; (b) private capture's JS loading a sibling → 403/404; (c) id_/download of HTML/SVG
  returns attachment+nosniff and does not execute; (d) app cookies absent from every REPLAY/DOWNLOAD request;
  (e) forged postMessage from a non-REPLAY origin ignored by the banner.

### A.5 In-container verification commands (run inside the dev container, never on the host)
```
# pywb toolchain sanity (already confirmed read-only):
wayback --help; wb-manager --help
# A-S1 static collection spike (background the server; kill only your PID):
cd /tmp && wb-manager init synth &&
  wb-manager add synth <repo>/fixtures/synth/synthetic.warc.gz
# WEB engine + internal CDX (A-S2/3) use the app venv:
pytest -q   # from services/web, with the app venv active
# curl checks against a backgrounded pywb/uvicorn on the container network.
```
*(These are the commands to run during the build; this plan did not run them. The venv paths are
the dev container's; confirm they exist before running.)*

### A.6 Open forks (A)
- **OF-1 (who serves `id_` in prod):** Caddy routes DOWNLOAD→`api:8080` (apps/api), but the finished `id_`
  implementation is the FastAPI web-engine (`app.py:144-212`). Options: (a) apps/api proxies id_ to web-engine;
  (b) also mount web-engine on the DOWNLOAD origin for `/web/{ts}id_/*`; (c) pywb serves id_ on a download host.
  Recommend (b) or (a) so the audited Python id_ path is the one in production. **Needs coordinator decision.**
- **OF-2 (index source contract):** confirm `/internal/cdx` closest/nearest/matchType semantics satisfy pywb's
  `RemoteIndexSource` without surprises; else add a thin pywb index-source shim. Prove in A-S3.
- **OF-3 (storage resolver):** file:// (local volume, now) vs s3:// (Garage/Mega, CONTRACT §11.2 shared object).
  Pick per deploy; ensure pywb and WarcStore resolve the **same** object.
- **OF-4 (CSP tightness vs faithful replay):** the exact REPLAY CSP that both contains archived JS and renders
  real captures — needs the browser spike; Caddyfile §4b alignment.
- **OF-5 (private replay):** v1 = public-only replay (defer per-capture signed-capability + partitioned-cookie,
  replay-security §6) until the Phase-6 session subsystem lands, or build it now? Recommend defer; ship public
  replay first.
- **OF-6 (dev single-host):** D32 says dev uses the `/web` path as the REPLAY stand-in. Confirm the frame shell +
  iframe work cross-*port* in dev (not cross-site) with a loud "not isolated" warning, matching `app.py:65-73`'s
  single-origin warning for id_.

---

## B. Public-mode origin enforcement in `services/web`

### B.1 Goal + observable acceptance criteria
**Goal:** `validate_public_origins()` stops being an unconditional refusal and becomes a real check, so a WEB
engine given `IA_MODE=public` + three correctly-distinct HTTPS registrable-domain origins **boots**, and a
mis-configured one still **fails closed**. This unblocks `docker-compose.prod.yml` from running the WEB engine in
public mode (removes the documented deviation in `deploy/README.md:107-124`).

**Acceptance:**
1. `IA_MODE=public` + three distinct HTTPS eTLD+1 origins → import succeeds, `/healthz` 200.
2. `IA_MODE=public` + any two origins sharing a registrable domain (eTLD+1) → RuntimeError at import (fail-closed),
   message names the clashing pair (parity with `@ia-foss/core`'s message, `config.ts:132-139`).
3. `IA_MODE=public` + any origin not `https://` → RuntimeError (HTTPS-required, replay-security §4), with a
   documented local-plaintext escape hatch for the smoke test (matching Caddy's `http://host:port`
   allowance, `deploy/README.md:126-150`).
4. Self-host (default) → no origin requirement; single-origin allowed with the existing loud warning
   (`config.py:62-63`, `app.py:65-73`).
5. The three-registrable-domain decision for the SAME input agrees with the ITEMS engine's `validateConfig`
   (`packages/core/src/config.ts:118-160`) on the fixture cases in `config.test.ts` (shared vectors).

### B.2 Recommended approach + key decisions/trade-offs
**Recommendation (one paragraph).** Give `Settings` the three origin URLs (read from the **same** env the TS
engine and Caddy use — `IA_BASE_URL`/`IA_REPLAY_BASE_URL`/`IA_DOWNLOAD_BASE_URL`), and rewrite
`validate_public_origins()` to, **only in public mode**, parse each URL, require `https` scheme, compute each
registrable domain (eTLD+1) and assert all three differ, and assert the download host is distinct (it already
falls out of the three-distinct rule). For the eTLD+1 computation, **add `publicsuffix2`** (pure-Python, bundles
a PSL snapshot, no network at boot) rather than `tldextract` (heavier, wants to fetch/cache the list).
Crucially, the TS side's `siteOf()` is a **naive last-two-labels heuristic, not a real PSL**
(`config.ts:99-106`), so "agree with the TS engine" and "use a real PSL" conflict. Recommend: **ship the real PSL
in Python now** (it is strictly safer — it won't wrongly treat `a.example.co.uk` and `b.other.co.uk` as distinct),
and **file a paired ticket to upgrade `@ia-foss/core` to a real PSL (e.g. `tldts`)** so both engines converge;
in the interim both are *conservative* (a real PSL and the 2-label heuristic can disagree only by the heuristic
flagging MORE things as same-site, which is fail-safe for this boot check). Keep the failure behavior exactly as
today — raise `RuntimeError` at import so uvicorn refuses to boot — but now it raises only on a real violation.

**Key decisions / trade-offs:**
- **D-B1: PSL dependency = `publicsuffix2`** (offline, pure-python, small). Alternatives: `publicsuffixlist`,
  `tldextract` (network/cache). Add to `services/web/pyproject.toml` `dependencies` (currently none cover this,
  `pyproject.toml:16-26`).
- **D-B2: Config surface.** Add to `Settings` (`config.py:13-47`): `app_base_url`, `replay_base_url`,
  `download_base_url`, each `str | None`, with `validation_alias` on `IA_BASE_URL`/`IA_REPLAY_BASE_URL`/
  `IA_DOWNLOAD_BASE_URL` (so the engine reads the SAME names as compose/Caddy/TS). Optional
  `allow_insecure_origins: bool=False` escape hatch for the plaintext smoke test.
- **D-B3: What "distinct" means** = distinct **registrable domain (eTLD+1)** per the PSL, matching CONTRACT §5 /
  replay-security §1 ("three distinct eTLD+1") — not distinct host, not distinct port. This is stricter and more
  correct than the TS `siteOf` 2-label split; document the intentional divergence + the convergence ticket.
- **D-B4: HTTPS required in public mode** (replay-security §4: "All three origins are served over HTTPS only" so
  `Secure` cookies and `wss:` survive). Escape hatch only when `allow_insecure_origins` is explicitly set AND the
  hosts are loopback/`.localhost` (dev smoke parity).
- **D-B5: Scope of "done".** B makes the engine *boot* and *assert the invariant*. B does **not** by itself make
  raw `id_` safe to serve on a shared origin — in public mode the engine must still only serve id_ on the
  DOWNLOAD origin (OF-1). So B also tightens the existing defensive guard: the `web_replay` id_ branch currently
  `404`s whenever `settings.public_mode` is true (`app.py:178-179`) — once the engine can boot in public mode,
  replace that blanket 404 with an **origin-aware** guard (serve id_ only when the request Host == download
  origin), or keep id_ off the web-engine entirely per OF-1. **Non-goal:** implementing the per-capture private
  capability scheme (replay-security §6) — that is Phase-6/A-S7.
- **D-B6: Non-goals.** No change to self-host behavior; no new public endpoints; no PSL auto-update daemon
  (pinned snapshot, bump via dependency update).

### B.3 Build slices (B)
**B-S1 — Settings gains the three origin URLs.**
- *Files:* `services/web/ia_foss_web/config.py` (fields + aliases). *Proof:* a unit test sets the env and asserts
  `Settings()` reads all three. *Risk:* low.

**B-S2 — `validate_public_origins()` real implementation + PSL dep.**
- *Files:* `config.py` (rewrite the function; add a `_registrable_domain()` helper), `pyproject.toml` (add
  `publicsuffix2`), `services/web/tests/test_config_public.py` (new). *Proof:* table-test the vectors from
  `packages/core/src/config.test.ts:32-58` (shared cases: replay shares app site → error; download shares →
  error; three distinct → ok) PLUS HTTPS-required and a multi-label-TLD case the naive heuristic gets wrong.
  *Risk:* medium — PSL edge cases (`co.uk`, `github.io`, punycode). Pin the test vectors.

**B-S3 — id_ origin-aware guard in public mode (reconcile with OF-1).**
- *Files:* `app.py:178-179` (replace blanket public-mode 404 with Host/origin check), possibly a `download_host`
  helper in config. *Proof:* in public mode, `GET {DOWNLOAD}/web/{ts}id_/...` 200 (attachment), same path on
  `{APP}`/`{REPLAY}` Host → 404. *Risk:* medium — depends on OF-1's resolution (if apps/api owns download, this
  slice may instead be "web-engine never serves id_ in public; apps/api proxies").

**B-S4 — Deploy wiring: inject public mode into the web-engine.**
- *Files:* `deploy/compose/docker-compose.prod.yml:127-141` (add `IA_MODE=${IA_MODE}` + the three
  `IA_*_BASE_URL` to the `web-engine` service), `deploy/README.md:107-124` (remove the "do not add IA_MODE"
  deviation note; document the now-native enforcement). *Proof:* `docker compose ... config` resolves;
  `web-engine` boots in public mode in the smoke test (`deploy/README.md:126-150`) with three distinct origins.
  *Risk:* low — but coordinated with B-S2 landing first, or the stack breaks (this is why the deviation exists).

### B.4 Security section (B)
- The whole point is **fail-closed correctness**: a weaker host-string check "would still accept sibling
  subdomains of one registrable domain (a `Domain=` cookie would leak)" — `config.py:58-63` states exactly the
  risk B must not reintroduce. A real PSL prevents `app.example.org`/`replay.example.org` (same eTLD+1) from being
  wrongly accepted as isolated.
- HTTPS-required protects `Secure` cookies and `wss:` (replay-security §4); plaintext in public mode would strip
  `Secure` (`cookie_rewriter.py` per CONTRACT §5) and expose session cookies.
- The check is **boot-time and total** (raise, not warn) — matching the ITEMS API's "refuses to start"
  (`deploy/README.md:112-116`). No partial public mode.
- **SSRF is not in B's surface** (no URL fetching here), but B must not introduce a PSL that fetches a remote list
  at boot (another reason for `publicsuffix2`'s bundled snapshot over `tldextract`).

### B.5 In-container verification (B)
```
# unit tests (app venv, from services/web):
pytest -q tests/test_config_public.py
# boot in public mode with three distinct origins (should NOT raise):
IA_MODE=public IA_BASE_URL=https://a.example.org \
  IA_REPLAY_BASE_URL=https://b.example.net IA_DOWNLOAD_BASE_URL=https://c.example.io \
  python -c "import ia_foss_web.app"
# mis-config (shared site) should raise:
IA_MODE=public IA_BASE_URL=https://a.example.org \
  IA_REPLAY_BASE_URL=https://b.example.org IA_DOWNLOAD_BASE_URL=https://c.example.io \
  python -c "import ia_foss_web.app" ; echo "exit=$?"
```
*(The venv paths are the dev container's; confirm the venv exists before running. This plan did not run these.)*

### B.6 Open forks (B)
- **OF-7 (PSL agreement):** ship real-PSL in Python + file the TS upgrade ticket (recommended), OR mirror the TS
  2-label heuristic bit-for-bit now and upgrade both later? Recommend the former (safer; both stay conservative in
  the interim). **Maintainer call** since it touches `packages/core` (owned by ITEMS — so B files the ticket, does not edit TS).
- **OF-8 (dep approval):** adding `publicsuffix2` to `services/web` needs the same kind of nod the fixity slice's
  `cryptography` ask got. Confirm before adding.
- **OF-9 (local-plaintext escape hatch):** exact predicate for allowing `http://` in public mode (loopback only?
  `allow_insecure_origins` flag?) — align with Caddy's smoke-test allowance (`deploy/README.md:126-150`).

---

## C. Cross-cutting notes
- **Ordering:** B can land independently and quickly (unblocks the prod stack); A is larger and spike-gated. B-S2
  before B-S4. A-S1→A-S3 is the critical path (index+bytes); A-S4→A-S6 is the shell/edge; A-S7 is a hook.
- **D16′ invariant:** keep Postgres the single live index — do NOT let pywb's `autoindex` create a second one.
- **Rules honored:** read-only investigation; no source edited, no commits, no servers started; diagnostics stayed
  in the scratchpad; only this plan file written. In-container checks were read-only inspections (not runs of the
  app), so nothing here is claimed "verified" beyond "read the installed source / read the repo".
- **Fixture:** all A/B acceptance uses `fixtures/synth/synthetic.warc.gz` (+ the §8 adversarial additions) (D18).
```


---

# Addendum — review dispositions (binding)


A review of this plan (REVISE) raised 5 findings; all 5 were accepted. Binding on the build.

## R1 (high) — pywb index/bytes are PUBLIC-ONLY before any public-ingress wiring
- `/internal/cdx` (A-S2) MUST filter to **published + `visibility=public`** rows, and apply that filter BEFORE nearest-capture selection and pagination on EVERY lookup (not just hide the endpoint). `anonymous=False` is WRONG for the pywb-facing source — pywb is anonymous public ingress.
- The pywb byte resolver (A-S3) must resolve ONLY public captures' bytes (fixed storage prefix + validated filename); it must not be able to reach a private capture's WARC range.
- Private/unlisted replay is a SEPARATE, fully-implemented authenticated flow — DEFERRED to v2 (ties to the session subsystem). v1 replay is public-only. Remove A-S7's claim that the visibility filter already protects a private path.

## R2 (high) — banner↔frame messaging via MessageChannel, not origin strings
- Keep the REPLAY iframe sandboxed WITHOUT `allow-same-origin` (opaque origin — correct for isolation). Therefore `event.origin` is `"null"` and origin-string matching cannot work.
- Design a **source-bound `MessageChannel`**: the trusted APP-origin frame shell creates the channel and hands one `MessagePort` to the sandboxed replay document at load; navigation/history/banner sync flows over that port (validate `event.source`/port identity, never accept arbitrary null-origin `postMessage`). Fork `wb_frame.js` accordingly. Browser-level coverage for legit navigation AND forged-message rejection.

## R3 (high) — modifier/origin routing (resolves OF-1)
- **DOWNLOAD origin serves raw `id_`/`ir_`** via the audited FastAPI web-engine handler (`services/web` `app.py` identity path), which forces `Content-Disposition: attachment` + nosniff. The committed `Caddyfile` currently routes DOWNLOAD→`api:8080`; reconcile: route identity-modifier paths on the download origin to the web-engine (`web-engine:8081`), or have apps/api proxy them to it — prefer Caddy path-routing to the audited handler directly.
- **REPLAY origin (pywb) REJECTS `id_`/`ir_`** (identity is not rewritten replay). **APP/DOWNLOAD reject rewritten modifiers** (`mp_`/`if_`/`im_`/`js_`/`cs_`/`oe_`). Enforce at the Caddy edge with explicit rules; acceptance tests hit each origin directly with each modifier class.

## R4 (medium) — dedicated banner/calendar metadata (don't overload public CDX)
- Add an authorized capture-metadata/calendar response exposing `collection`, `source`, `provenance`, and a stable capture identity for the banner. KEEP the public 7-field CDX wire contract (`cdx.py` ALL_FIELDS) unchanged. Update the Next banner/calendar UI consumer to read the new surface.

## R5 (medium) — URL-calendar vs site-wide list semantics
- `/web/*/{url}` (URL calendar) returns captures of THAT exact URL (fixture: 2 for the root URL). The all-7-rows listing is a DISTINCT site-wide/prefix query needing an explicit trailing wildcard. Fix the acceptance tests to keep the two semantics separate (don't expect exact-URL calendar to return sibling-path captures).

## Build order note
Part **B (public-mode origin enforcement + `publicsuffix2`)** is small, self-contained (`services/web/config.py`), and UNBLOCKS the prod stack's WEB engine in public mode — build it FIRST (independent of the big Part A). Part A (pywb framed replay) is the large piece; build after the auth slices quiet down. OF-8 (`publicsuffix2` dep) APPROVED. Do NOT edit `packages/core` `siteOf()` (ITEMS-owned) — ship the real PSL in Python now, file a ticket to upgrade TS later.
