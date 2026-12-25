# IA-FOSS — Decisions log

Append-only record of what was decided and why. The current design lives in `docs/CONTRACT.md` and
`docs/design/`; this log explains how it got there.

## 2026-11-11

- **D1 — What we're building.** A self-hostable, production-ready Internet Archive: a Wayback clone (WEB engine)
  + an archive.org item/files system (ITEMS engine), two cooperating but independently deployable engines.
- **D2 — Reuse, don't reinvent.** Orchestrate proven FOSS (pywb replay, browsertrix capture, warcio, WACZ) behind
  swappable interfaces ("interchangeable fetchers; let external crawlers submit jobs"). → project is **AGPL-3.0-or-later**.
- **D3 — Stack = Hybrid & polyglot, best-fit per component (not dogmatic; IA mixes PHP/Python/etc.).**
  TS control-plane (`apps/api` Fastify, `apps/web` Next.js, `apps/worker` BullMQ) + Python services
  (`services/replay` pywb-as-ASGI, `services/warc` warcio+CDXJ+CDX API, `services/derive` derive modules).
  Boundary = HTTP + shared Redis queue; avoid cross-engine coupling via private DB tables.
  *Rationale:* pywb/warcio/`internetarchive` lib are Python ("years of edge cases"); modern UI/admin is TS.
- **D4 — IA compatibility = drop-in byte-for-byte.** ias3 S3 API + CDX Server API match IA so `ia` CLI, the
  `internetarchive` lib, and wayback-machine-downloader work unmodified. Golden-file compat tests gate it.
- **D5 — Digests: dual.** SHA-1 (`sha1:B32`, IA form) at CDX/ias3 boundaries for compat; **SHA-256 internally** for
  content-addressed dedup + integrity. WARC `revisit` records for duplicate payloads.
- **D6 — Import-first / read path first.** WARC/WACZ/HAR import + IA backfill + replay + CDX before native crawling.
- **D7 — Storage.** S3-compatible behind one `Storage` interface + a local-FS adapter for zero-dep start.
  Default self-host = **Garage** (NOT MinIO — OSS edition archived 2026).  Any S3 via `S3_*`.
- **D8 — Tenancy.** One codebase; `IA_MODE=self-host` (closed defaults) vs `IA_MODE=public` (open reg, quotas,
  moderation, takedowns). Per-collection visibility `public|unlisted|private` is first-class (private never in search/CDX/calendar).
- **D9, D10** — withdrawn (local repo layout and commit conventions; not relevant outside the original setup).

- **D11 — Review:** the plan and each phase diff are reviewed by more than one AI model before they land.
- **D12 — Fixture:** an external, third-party capture drove the first replay/CDX acceptance tests. *(Revised by D18.)*

## 2026-11-11 — after the first design review

- **D13 — Engine boundary = language boundary.** WEB engine (ingest, WARC, CDXJ/CDX index + API, replay, backfill) is
  **all Python** with its own Postgres schema + migrations; ITEMS engine (items, ias3, metadata, derive orchestration, UI)
  is **TS**. Drop the TS `packages/ia-compat` (SURT/CDXJ) — Python is the *only* canonicalizer/index writer (two canonicalizers
  that must agree bit-for-bit = silent replay misses). Realizes the newer spec's two-independent-cores goal.
- **D14 — Digest model.** WARC is canonical for web captures. **SHA-1 payload digest = dedup + checkpoint key** for import
  (CDX only gives SHA-1). Encodings differ: bare base32 in CDX, `sha1:<b32>` in WARC headers, hex in `/metadata`. Three hash
  targets (decoded payload / WARC block / whole file). Verify SHA-256+length before writing a revisit from untrusted uploads.
  **SHA-256 content-addressing for item files only.**
- **D15 — Replay topology.** App origin `/web/...` serves only a trusted frame shell; `id_`/`im_`/sub-resources redirect to the
  isolated replay origin; **token-based (non-ambient) auth** for private collections; private collections filtered from global
  `/web` + CDX. **pywb runs as its own WSGI process** (it's WSGI/gevent, not ASGI). Spike pywb range-reads vs Garage/Mega.
- **D16 — Index.** v1 = OutbackCDX (or a Postgres capture table); **flat CDXJ is export/rebuild format, not the live index.**
- **D17 — Jobs.** Postgres is the job system of record (leases + heartbeats); BullMQ only for dispatch. Multi-week backfills /
  long transcodes keep durable state in Postgres (survive Redis loss).
- **D18 — Fixture (revises D12).** Build a **synthetic, self-authored WARC fixture in-repo**; keep the third-party capture as a
  LOCAL, optional, git-ignored fixture (third-party copyrighted — must not ship in a public AGPL repo; it also has no WARC/HAR).
- **D19 — Checksums in the upload path** (streaming md5/sha1/sha256/crc32) at Phase 3, not in a derive module (ias3 compat needs them).
- **D20 — Insert Phase 0.5** before parallel Phase 1: rewrite `packages/core` + `schema.prisma`, stand up the Python WEB-engine
  contract, run the compat spike, and settle D14/D15/D16. Only then freeze contracts and fan out parallel agents.
- **D21 — Compat facts CONFIRMED by spike** (internetarchive 5.12.1, pywb 2.11.0 inspected in-container):
  - `ia`/`internetarchive`: `host` configurable (`general.host`, default `archive.org`) **but code forces host to contain
    substring `archive.org`** (`session.py:131-133`); **S3 uploads HARDCODED to `s3.us.archive.org`** (session.py:296/503,
    files.py, item.py, api.py:640) — host config does NOT redirect uploads. Metadata/download/search use `{host}`.
  - → **"Drop-in unmodified" = DNS/host override** of `archive.org` (or a host literally containing it) AND `s3.us.archive.org`
    → our instance, with TLS. Not pure config. We will ship a documented override helper + honest scoping.
  - Full `ia` API surface to implement: `/metadata/{id}`, `/download/{id}/{file}`, `/services/tasks.php`, `/services/search/...`,
    `/services/xauthn`, `/services/check_identifier.php`, `/services/reviews.php`, `/services/flags`, `/services/user.php`,
    `/account/s3.php`, `/advancedsearch.php`, and S3 at `s3.us.archive.org`.
  - **pywb 2.11 = WSGI/gevent (not ASGI)** → run as its own WSGI process (confirms D15).
  - Licence corrections: treat **pywb as GPL-3.0**, **BookReader as AGPL-3.0**. AGPL project choice holds.

## 2026-11-11 — after the second design review (converges with the first). Amendments + new decisions.

- **D13′ (narrows D13).** Boundary = **service responsibility & data ownership** (language alignment is a consequence, not the rule).
  WEB owns ingest/capture-manifests/canonicalization/index-mutation/replay-resolution/backfill; ITEMS owns item namespaces/file
  revisions/metadata/ias3/derive-orchestration. **Separate DB roles + migrations even in one Postgres; neither engine reads the
  other's private tables; standalone auth (WEB-only must not need the ITEMS DB).** **The cross-language authority is versioned
  HTTP/manifest schemas, NOT TS interfaces** — define JSON date/bigint/nullable/pagination/error/async-op encodings explicitly.
- **D14′ (replaces D14).** **Four distinct identities:** capture identity (internal id + source-record id + collection/import
  context); payload lookup (SHA-1, compat + candidate match); verified payload equality (SHA-256 + length / byte compare); storage
  integrity (whole-object checksum); import checkpoint (source cursor + per-record state). A payload digest **cannot** identify a
  capture → `uniqueByDigest` dedups *storage* but **keeps every capture record**. Define the exact digest byte-domain (WARC entity
  body; account for transfer/content encoding — not "decoded payload" hand-wave). SHA-256-verify every payload accepted for revisit
  dedup **including backfills**; retain the upstream-advertised digest separately when reconstructed bytes differ.
- **D15′ (sharpens D15).** A frame does NOT create origin isolation — enforce the separate replay origin in deployment (CSP + real
  cross-site). Specify routing for every modifier (normal/`if_`/`mp_`/`id_`/`im_`/`js_`/`cs_`/`oe_`), iframe sandbox, host-only
  cookies, strict CORS/CSRF, exact `postMessage` origin+source checks, private auth across rewritten subresources/redirects/caches.
  **Scope private capabilities per-capture, not collection-wide** (hostile archived JS can read the token). `/download` of raw
  HTML/SVG/active files needs its OWN untrusted origin (replay isolation doesn't cover it).
- **D16′ (decides D16).** **v1 live index = Postgres capture table** (transactional publication + authorization; no extra service),
  pending a Phase-0.5 spike proving pywb integration + exact/prefix queries. OutbackCDX stays a later option. **Filter authz +
  exclusions BEFORE limit/collapse/counts/nearest/pagination** (post-filter leaks info + breaks paging). Flat CDXJ = export/rebuild only.
- **D17′ (sharpens D17).** BullMQ = optional notification only; Python workers never implement its protocol. Specify transactional
  enqueue/**outbox**, lease expiry, **fencing tokens**, attempts, cancellation, retry classification, reconciliation. Each engine owns its jobs.
- **D22 — Compatibility is tiered, via a confined profile.** Replace blanket "byte-for-byte/works unmodified" with a documented
  **operation matrix** (tested client versions × commands × endpoints × explicit exclusions). Ordinary deployment = IA-compatible
  APIs on **operator-owned domains**. Unmodified `ia` upload needs an **opt-in confined client network profile** (container/netns +
  local DNS mapping of `archive.org`/`s3.us.archive.org`/`web.archive.org` + a local CA trust bundle scoped to that profile — never
  machine-wide, never disable TLS verify). **Host-based routing** at the compat ingress; forward signed host/path/query unchanged
  through signature verification (don't redirect signed uploads). **Run backfill workers OUTSIDE the profile** (else `web.archive.org`
  loops into our own mirror → false provenance). Don't rely on the `archive.org`-substring workaround.
- **D23 — Publication is a distributed transaction.** Write+verify an immutable WARC segment → publish its manifest → expose index
  rows; define recovery for objects-without-rows, rows-without-objects, duplicate retries, interrupted segments. Never publish
  offsets into an unfinished/replaceable object. Backup/restore needs portable manifests covering membership/ACLs/exclusions/
  checkpoints/publication-state (WARC alone can't reconstruct a deployment).
- **D24 — ITEMS model = logical files + revisions.** `(itemId, filename)` uniqueness + a revision model; define overwrite semantics;
  generated `_meta.xml`/`_files.xml` stay consistent with metadata/file changes; derive must not publish against replaced inputs.
  **Physical storage = immutable SHA-256 blobs + file revisions; `{identifier}/{filename}` is the LOGICAL/export namespace** (don't
  keep two physical layouts). Lossless internal metadata model + a separate IA-wire serializer (`licenseurl` etc.). Item identifier
  `[A-Za-z0-9._-]{3,100}`, kept separate from org slugs. ias3 auth: LOW verifies against a hash; SigV2/V4 needs encrypted-at-rest key material.
- **D25 — Imports are an attack surface from Phase 1.** Separate privileged LOCAL CLI import from remote API import; bound
  extraction/parsing (zip bombs, path traversal, huge headers, crafted filenames); reject arbitrary remote references by default.
  Split `sourceRef` into local-path vs object-key. Default import status filter = ALL codes (not just 200) for faithful replay.
- **D26 — Contract authority artifact.** Phase 0.5 produces `docs/CONTRACT.md` (+ JSON Schemas) = the frozen, versioned wire/data
  spec both the TS and Python engines implement. Code (Prisma/TS, Python migrations) follows CONTRACT.md, which is reviewed/frozen first.
- **D27 — Digest-level takedown is opt-in policy.** URL/item exclusion ≠ content-wide exclusion. Revisit resolution must honor both,
  but darkening one URL must not auto-darken every identical payload.
- **D28 — The `ia` drop-in gate needs only `LOW` auth (source-verified, `internetarchive` 5.12.1).** The client builds **no**
  SigV2/V4 anywhere (whole-tree grep `aws4|sigv|hmac|signature|boto` empty; only `auth.S3Auth` → `LOW {access}:{secret}`,
  `auth.py:73`). ⇒ (a) `ia` acceptance gate = verify `LOW` vs `secret_hash` only; **SigV2/V4 + `secret_enc` is a SEPARATE
  "non-`ia` S3 client" compat target** (keep `secret_enc` in schema per D24, don't gate v1 `ia` compat on it). (b) **No multipart**
  in the client path — single `PUT` of whole body to **hardcoded** `s3.us.archive.org` + 503/`check_limit` retry; whole-file md5/sha1
  is a server-side obligation. (c) **`/account/s3.php` is a human HTML page**, not called by the lib; programmatic keys =
  `/services/xauthn/?op=login`. (d) **`ia copy` sends `x-amz-copy-source` + `x-amz-metadata-directive`** (no signature) — if `copy`/
  `move` are in-scope the ias3 server must honor those two headers. (e) Compat-surface **error shape = IA's** (ias3 S3-XML; native
  JSON = bare `error` field, NOT our `{error:{code,message}}`). Full matrix: `docs/contract/ias3-operation-matrix.md`.
- **D29 — pywb 2.11.0 defaults are unsafe for public cross-site replay; harden at the edge (source-verified).** pywb's CSP is applied
  **only on the `mp_` modifier** (`rewriterapp.py:135`) and is permissive; `wb_frame.js` postMessage targets `'*'` (`:146,153,269`);
  the proxy path reflects `Origin` + `ACAC: true`; Content-Disposition is kept (not forced attachment). ⇒ Edge MUST: set a host-pinned
  CSP on **every** REPLAY/DOWNLOAD response (all modifiers); use exact `targetOrigin` + validate `event.origin`+`event.source`; strip
  reflected CORS; force `attachment`+`nosniff` on DOWNLOAD; require HTTPS. Private replay = per-capture signed capability → once-consumed
  `HttpOnly; Partitioned` session cookie + per-capture server-side re-auth of every subresource (never a collection-wide token). Full
  contract: `docs/contract/replay-security.md`. Open edge Qs: exact `Permissions-Policy`/COEP set; CHIPS cookies vs edge-signed subresource URLs.
- **Open questions:** confirm compat tiers scope (how far to chase `ia`/wayback-downloader drop-in); Postgres-vs-OutbackCDX
  for larger instances; whether to ship the confined DNS/TLS compat profile in v1 or later. Provisional defaults adopted per reviews.
  **→ RESOLVED 2026-11-12 (D30).**

## 2026-11-12 — the three open scope questions resolved → CONTRACT.md frozen to 1.0.0

- **D30 — v1 scope locked (maintainer decisions, 2026-11-12).** The three open questions are answered; all three provisional reviewer-recommended defaults are confirmed, and `docs/CONTRACT.md` is **frozen to 1.0.0**.
  1. **Ship Tier-B later.** v1 ships **Tier A only** (IA-compatible APIs on operator-owned domains; the `ia` acceptance gate
     runs within Tier A — `LOW` auth, single-`PUT`, IA-shaped errors, per §7/D28). The **Tier-B confined DNS/TLS profile**
     (unmodified `ia` uploads with zero client config) is **designed but deferred to a post-v1 release** — kept in CONTRACT §9
     so Tier-A interfaces don't foreclose it, but not built, not gated, not shipped in v1. The §10 freeze/acceptance suite
     therefore **drops the unmodified-`ia`-through-the-confined-profile gate** from v1.
  2. **Keep the Postgres index.** v1 live index = **Postgres `web.capture`** (D16′ confirmed). OutbackCDX stays a documented
     later option for large instances; not v1.
  3. **Python-WEB / TS-ITEMS split confirmed** (D13′ confirmed). WEB engine = Python (WARC/CDX/replay/backfill, `web.*`);
     ITEMS engine = TS (ias3/metadata/download/derive, `items.*`); shared AUTH; versioned HTTP between them (CONTRACT §11).
  - **Consequence:** CONTRACT.md → **1.0.0 FROZEN**. It is now the authority Phase-1 parallel builders implement against;
    further changes require a version bump + review, not an inline edit. 

- **D31 — Wayback import UX + local Save-Page (maintainer feature direction, 2026-11-12).** Two user-facing capture flows, both
  already in the phase plan; this pins the intended UX.
  1. **Import from web.archive.org** (the backfill daemon, Phase 2): the user gives a URL or SURT pattern **plus a from–to
     time range**, and the UI shows a **preview estimate before confirming** — number of captures, approximate storage, and
     estimated time. Estimate source: a CDX diff against IA (`…/cdx?url=…&from=&to=`) gives the capture count + advertised
     lengths → storage ≈ Σ lengths (dedup-adjusted); time ≈ count ÷ (politeness concurrency, D22/D-backfill: concurrency 2,
     429/5xx backoff honoring Retry-After). Import fetches `…/{ts}id_/{url}` raw → deduped WARC revisit records with
     provenance (`WARC-Source-URI`, `X-Archive-Source`). **Backfill runs OUTSIDE the Tier-B confined profile** (D22) so
     `web.archive.org` resolves to the real IA, not our mirror.
  2. **Save Page Now** (native capture, Phase 5): a **Save button** captures a fresh snapshot with the IA-FOSS stack
     (browsertrix/own fetcher) → WARC/WACZ, `source=native`. This is a **local snapshot exclusive to this instance**
     (provenance distinguishes native-captured from IA-backfilled; never claims IA provenance).
  - UI scaffolds added now (`/import`, `/save`) showing the intended UX with an illustrative client-side estimate; wired to
    the WEB engine's CDX/backfill + capture endpoints in Phase 2/5. Not a CONTRACT change (these are engine features the frozen
    §3 watchlist/backfill + §11 already allow); revisit at Phase-2 design.

- **D32 — The Wayback front-end is a dedicated surface; URL scheme mirrors web.archive.org (user, 2026-11-12).**
  - **URL scheme:** capture lists at **`/web/*/{url}`** (leading `*` = timestamp wildcard = any time; the `{url}` may itself
    carry a trailing `/*` for a host prefix) and a single snapshot at **`/web/{timestamp}/{url}`**, exactly like the Wayback
    Machine — not a `?url=` query param. The scheme is stripped from the path URL, as archive.org does. Implemented as a Next
    `[...slug]` catch-all; `/web` is the landing.
  - **Dedicated host (topology):** real archive.org serves the web archive on its **own `web.` subdomain**
    (`web.archive.org`), purely for websites, separate from the item library on the apex. IA-FOSS matches this: the WEB engine
    is independently deployable (D13′) and the CONTRACT already gives it separate origins (§0 ownership, §5 APP/REPLAY/DOWNLOAD).
    **Production topology:** Wayback UI on `web.{host}` (host-based routing at the edge); items UI on the apex; replay on a third
    origin. The single-host dev build uses the `/web` path as the stand-in — no code coupling, so the Wayback UI + WEB engine
    can be split to their own host without touching ITEMS. (Deploy wiring is Phase 7.)
