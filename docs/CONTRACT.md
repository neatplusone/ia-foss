# IA-FOSS CONTRACT — wire & data authority

**Version:** 1.0.0 · **Status:** FROZEN (2026-11-12) · Updated 2026-11-12

This is the single cross-language authority (D26). TypeScript (ITEMS) and Python (WEB) both implement *this*, not each
other's code. When this doc and older plan text disagree, **this wins**. Freeze = bump to 1.0.0 + tag; only then may
parallel builders start. Companion machine-checkable schemas live in `docs/contract/*.schema.json` (added alongside).

Backed by decisions D1–D30 in `DECISIONS.md`. Frozen 2026-11-12 after the three open scope questions were resolved (D30): **v1 = Tier A compat only** (Tier B deferred), **Postgres capture
table is the v1 live index** (OutbackCDX deferred), **Python-WEB / TS-ITEMS split confirmed**.

---

## 0. Engines & ownership (D13′)
Two engines, independently deployable, **no reads of each other's private tables**; they talk only over versioned HTTP.

| Engine | Lang | Owns (DB schema) | Public surface |
|---|---|---|---|
| **WEB** (wayback) | Python | `web.*` (captures, payloads, segments, web-collections, exclusions, watchlists, checkpoints) | `/web/*` replay, `/cdx/search/cdx` |
| **ITEMS** (filebase) | TS | `items.*` (items, file revisions, metadata, keypairs, derive tasks) | ias3 S3 API, `/metadata`, `/download`, `/details`, `/advancedsearch.php` |
| **AUTH** | TS (shared lib + service) | `auth.*` (users, sessions, memberships, API keypairs) | issues tokens/keypairs; both engines validate via JWT/introspection, **not** by reading `auth.*` directly |

Separate DB roles + migrations per schema even in one Postgres. WEB-only deploy must authorize requests without the ITEMS DB
(it validates signed tokens offline / via the AUTH introspection endpoint).

---

## 1. Conventions

- **Timestamps:** 14-digit `YYYYMMDDhhmmss` **UTC** at URL/API boundaries; RFC3339 UTC in JSON bodies; store the original
  capture instant at full precision (`WARC-Date`, may carry sub-second) separately from the 14-digit key. **Reject impossible
  dates** (done in `core/ids.ts` `fromWaybackTimestamp` via round-trip check; the Python WEB engine must enforce the same).
  `from`/`to` accept 1–14 digits, padded (low→`...000000`, high→`...235959`).
- **Big integers:** byte sizes and WARC offsets are JSON **strings** (they exceed 2^53 and CDX already encodes them as strings).
  **One exception (2026-11-21):** the item total `item_size` in `GET /metadata/{id}` is a JSON **number**, as archive.org sends
  it — its clients require one (rclone rejects the whole document on a string). Only a total above 2^53 − 1 bytes (8 PB) is
  sent as a decimal string instead, so nothing is rounded. Per-file `size` stays a string, as on archive.org.
- **SURT:** canonical urlkey is computed **only by the Python WEB engine** (via `surt`/pywb). No other component canonicalizes URLs.
  Reference algorithm pinned by test vectors in `docs/contract/surt-vectors.json`.
- **Digest encodings (one value, three encodings):**
  - CDX `digest` field & public CDX: **bare base32 SHA-1** of the payload (e.g. `QQ3IES3HQ7NDD7SVLMD6ATO4XFM34AHQ`).
  - WARC headers & CDXJ `digest`: `sha1:<base32>`.
  - ias3 / `/metadata` `files[]`: **hex** md5 and **hex** sha1.
  - Internal integrity / content address: **hex SHA-256**.
- **Payload byte-domain (exact):** the HTTP response **entity body** with transfer-encoding removed (de-chunked) and
  **content-encoding preserved** (gzip stays gzipped) — this is what IA's `WARC-Payload-Digest` covers. (In an early third-party sample, `html/*` digests mismatched because those files had been content-*decoded*; `assets/*` matched because they were stored as-received.)
- **Errors:** native JSON APIs → `{"error":{"code","message","details?"}}` with the `ErrorCode` set in `core/errors.ts`;
  ias3 → IA-shaped XML + IA status codes; CDX → IA array-of-arrays (or text), never a JSON error envelope.

---

## 2. Identity model (D14′) — four distinct identities
A payload digest **cannot** identify a capture. Keep these separate:

1. **Capture identity** — `capture_id` (ULID). The event of observing one URL at one instant from one source. Unique per
   (source record), **not** per (url,timestamp): duplicate timestamps, methods, and request variants each get their own row.
2. **Payload lookup** — `sha1_b32` (compat + candidate match from CDX, which only gives SHA-1).
3. **Verified payload equality / content address** — `sha256` (hex) **+ length**. Dedup key for stored bytes. Before writing a
   `revisit` that reuses an existing payload, **verify sha256+length** (or byte-compare) — including for backfilled bytes, not
   just uploads. If reconstructed bytes don't match an upstream-advertised digest, store both and record the discrepancy.
4. **Storage integrity** — whole-object SHA-256 of each immutable storage object (WARC segment, item blob).
5. **Import checkpoint** — per job: source cursor (CDX `resumeKey` / WARC byte offset / HAR index) + per-record processing state.

`uniqueByDigest` (import) dedups **payload storage** but **retains every capture record** that referenced it.

---

## 3. WEB engine data model (`web.*`, Python-owned)

### web.payload  (content-addressed blob)
`sha256 (PK, hex)`, `sha1_b32`, `length (bytes, string)`, `sniffed_mime?`, `first_seen_at`.

### web.storage_object  (immutable WARC segment on object storage)
`id (PK)`, `storage_key`, `object_sha256`, `size`, `status[open|sealed|published]`, `created_at`, `sealed_at?`.
WARC naming: `{collection}/{yyyy}/{mm}/{prefix}-{yyyymmddhhmmss}-{serial}.warc.gz`. Open segments live on a **local persistent
volume with a single-writer lock**; sealed+verified → uploaded → `published`. Never reference offsets into a non-`published` object.

### web.capture  (the capture locator — internal; CDX is a projection of this)
`capture_id (PK, ULID)`, `urlkey (SURT)`, `original_url`, `timestamp (14d)`, `orig_datetime (rfc3339, full precision)`,
`http_method (default GET)`, `status (int or null for revisit)`, `mime`, `redirect_target?`, `record_type[response|revisit|resource]`,
`payload_sha256 (FK→web.payload, null for pure redirect bodies? no — redirects have a tiny body)`, `response_headers_digest`,
`warc_segment_id (FK)`, `warc_offset (string)`, `warc_record_id (urn:uuid)`, `refers_to_capture_id? (revisit closure)`,
`source[native|backfill|import_warc|import_har|import_dir]`, `source_record_ref?`, `provenance? (e.g. web.archive.org + orig headers)`,
`web_collection_id (FK)`, `visibility[public|unlisted|private]`, `published (bool)`, `created_at`.
Indexes: `(urlkey, timestamp)`, `(payload_sha256)`, `(web_collection_id)`, `(warc_segment_id)`. **Revisit rows carry
`refers_to_capture_id`**; resolve the closure at replay; handle dangling revisits (original out of scope) explicitly.

### web.collection, web.exclusion, web.watchlist, web.backfill_checkpoint, web.import_job
- `web.collection`: `id`, `slug`, `visibility`, `created_at`. (WEB's own — distinct from an ITEMS collection-item.)
- `web.exclusion` (D27): `id`, `type[surt_prefix|surt_exact|capture|payload]`, `target`, `reason`, `actor`, `created_at`, `audit`.
  URL/item exclusion ≠ content-wide (payload) exclusion; one darkened URL must not auto-darken every identical payload.
- `web.watchlist`: url pattern/domain, scope, politeness, owner. `web.backfill_checkpoint`: `(watchlist_id, urlkey, timestamp, digest)` + run/lifetime cursors.
- `web.import_job` + checkpoint per §2.5.

---

## 4. CDX — internal record vs public projection

**Internal** capture locator = full `web.capture` row (more than seven fields; includes offset, filename, record_id…).
**Public** `/cdx/search/cdx` (**plus alias `/web/cdx/search/cdx`**) is a *projection* and must match IA's wire shape:

- **Default fields (7, in order):** `urlkey timestamp original mimetype statuscode digest length`. `fl` selects/reorders.
- **digest** = bare base32 SHA-1. **length** = *compressed* WARC record size (documented: won't equal IA golden after our recompression).
  **statuscode** = `-` for revisit rows.
- **Params:** `url`, `matchType(exact|prefix|host|domain)`, `from`, `to`, `limit` (negative = last |N|), `offset`, `fl`,
  `filter` (`field:regex`, `!field:regex` negation, repeatable), `collapse` (`field` or `timestamp:N`, **adjacent-row** semantics),
  `output(json|text)`, `showResumeKey`/`resumeKey`, `page`/`pageSize`/`showNumPages`.
- **Wildcard url shorthand:** `host/*` ⇒ `matchType=prefix`; `*.host` ⇒ `matchType=domain`.
- **Ordering:** ascending `(urlkey, timestamp)`.
- **Authorization + exclusions are applied BEFORE** limit/collapse/count/nearest/pagination (D16′) — post-filtering leaks counts and breaks paging.
- Private/unlisted captures are excluded from anonymous CDX entirely (not just hidden from UI).

Live index = **Postgres `web.capture`** (D16′); a Phase-0.5 spike must prove pywb replay reads against it + representative
exact/prefix queries. Flat CDXJ is produced only for **export/rebuild** (`cdxj-indexer`-compatible lines, as in `fixtures/synth/synthetic.cdxj`).

---

## 5. Replay & download security contract (D15′, D29) — *source-verified vs pywb 2.11.0; full contract in `docs/contract/replay-security.md`*

The complete per-modifier routing table, CSP/sandbox/cookie/CORS/postMessage rules, and the private-replay capability scheme are
in **`docs/contract/replay-security.md`** (each claim tagged `[source]`/`[docs]`/`[OURS]`). Load-bearing facts and the edge
hardening they force (pywb's defaults are built for a trusted single-origin deploy and are **unsafe** for a public cross-site one):

**Origins (three distinct eTLD+1):** `APP_ORIGIN` (trusted app/UI), `REPLAY_ORIGIN` (isolated rewritten content), `DOWNLOAD_ORIGIN`
(untrusted raw bytes). A frame alone is NOT isolation — enforced by `validateConfig` (error in public mode if any two share a site).

**Routing:** `GET {APP}/web/{ts}/{url}` → trusted **frame shell** (pywb framed replay: `frame_mod=''`, `replay_mod='mp_'`,
`rewriterapp.py:53`) embedding REPLAY_ORIGIN in a sandboxed iframe + banner. Rewritten modifiers served from **REPLAY_ORIGIN**
(`'' mp_ if_ fr_ im_ js_ cs_ oe_ esm_ vi_ sw_ wkr_ wkrm_ wkrf_ ws_ uo_`). `id_`/`ir_` (identity, no rewrite) and any active raw
file → **DOWNLOAD_ORIGIN**, forced `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`. `GET {APP}/web/*/{url}` →
calendar (authz-filtered CDX).

**pywb defaults we MUST override at the edge (all source-confirmed):**
- **CSP gap:** `add_csp_header` applies pywb's CSP **only when `wb_url.mod == replay_mod` (`mp_`)** (`rewriterapp.py:135`), and the
  default is permissive (`'unsafe-eval' 'unsafe-inline' 'self' data: blob:` …). ⇒ The edge sets a **host-pinned CSP on EVERY
  REPLAY/DOWNLOAD response** (all modifiers, not just `mp_`), pinning subresource/`frame-ancestors`/`form-action` to the right origins.
- **postMessage:** `wb_frame.js` posts with target origin **`'*'`** and validates only `event.source` (`wb_frame.js:146,153,269`).
  ⇒ Fork the asset (or wrap) to use **exact `targetOrigin`** and validate **both `event.origin` and `event.source`** against an allow-list.
- **CORS:** pywb's proxy path reflects `Origin` + `Access-Control-Allow-Credentials: true` (`wbrequestresponse.py`). ⇒ Run framed/
  non-proxy and **strip reflected ACAO/credentials at the edge**.
- **Content-Disposition:** pywb keeps upstream disposition (does NOT force attachment). ⇒ DOWNLOAD_ORIGIN forces `attachment`+`nosniff`.
- **Cookies:** archived Set-Cookie are host-scoped + session-only; `Secure` is stripped on plain HTTP. ⇒ **HTTPS-only**; app session
  cookies are host-only and never sent to REPLAY/DOWNLOAD.

**Controls:** iframe `sandbox` **allow-scripts WITHOUT allow-same-origin** (opaque origin for cross-site archived content; residual
risk of hostile archived JS documented); CSRF on state-changing APP routes; optional COOP/COEP on APP_ORIGIN (open Q).
**Private replay (per-capture, never collection-wide):** a per-capture short-lived **signed capability** is consumed once at a
REPLAY_ORIGIN session-init redirect that sets an **`HttpOnly; Partitioned` session cookie** (unreadable by page JS); **every**
subresource/redirect is re-authorized **per-capture server-side**, so an authorized session can't read a sibling capture. A
collection token handed to archived JS would read siblings — forbidden. Presigned-GET revocation delay documented for darkened content.

## 6. ITEMS data model (`items.*`, D24) — *aligned to code (schema.prisma + core/{domain,storage}.ts); edge rules still to pin in 0.2*

Authoritative tables are `packages/db/prisma/schema.prisma` (schema `items`/`auth`); the TS public shapes are
`packages/core/src/domain.ts`; storage keys are `core/storage.ts` `storageKeys`. This section is their prose contract.

### 6.1 Item
`items.item`: `id (cuid PK)`, `identifier (unique, [A-Za-z0-9._-]{3,100}, case-sensitive)`, `mediatype`
(`texts|movies|audio|image|software|data|web|collection`), `state[draft|active|darked]`, `visibility[public|unlisted|private]`,
`item_size (bigint, bytes)`, `created_by?`, `created_at`, `updated_at`.
- **Collections are items** (`mediatype=collection`); membership is the multivalued metadata key `collection` — **no** separate
  collection table. Membership lookup uses the `(key,value)` index on `metadata_field`.
- **Reserved identifiers** (excluded at creation, case-insensitive): `search`, `details`, `download`, `metadata`, `services`,
  `account`, `web`, `cdx`, `advancedsearch`, `admin`, `api`, plus any colliding with a route prefix. (Enforced in app, not DB.)
- `item_size` is the sum of **current** original+derivative revision sizes; recomputed on publish/overwrite/darken, not per-blob.

### 6.2 Logical files & immutable revisions (overwrite = new revision, D24)
`items.item_file`: `(item_id, filename)` **unique**, `current_revision_id?` → the served revision. The stable public URL
`{identifier}/{filename}` always resolves through `current_revision`.
`items.file_revision`: `(file_id, revision)` **unique**, monotonically increasing per file; `source[original|derivative]`,
`payload_sha256 (hex, content address)`, `md5 (hex)`, `sha1 (hex)`, `crc32? (hex)`, `size (bigint)`, `format? (PRONOM/media type)`,
`mtime?`, `derived_from?`, `state[uploading|complete|darked]`, `created_at`.
- **Overwrite semantics:** re-PUT of an existing filename creates `revision = max+1` in `uploading`, seals the blob, verifies
  `payload_sha256`+`size`, then atomically flips `item_file.current_revision_id`. Old revisions are retained (history/fixity), not
  deleted. A reader never sees a half-written revision (current pointer flips only after `complete`).
- **Physical vs logical:** bytes live **once** at `blobs/<sha256[:2]>/<sha256[2:4]>/<sha256>` (content-addressed; two files/items
  with identical bytes share the blob). `items/{identifier}/{filename}` and `items/{identifier}/{identifier}_{meta,files}.xml` are
  **export/serialization keys only** — never a second physical copy. ias3 upload staging is `uploads/incoming/{uploadId}` until sealed.
- **Checksum set** mirrors what IA emits in `_files.xml`: md5+sha1(+crc32) hex are carried per revision; sha256 is the internal
  content address (not surfaced in IA-compat output unless `fl` requests it). All four are computed over the stored bytes (§1 payload domain).

### 6.3 Metadata (lossless, multivalued)
`items.metadata_field`: `(item_id, key, value, idx)`; repeated keys (`subject`, `collection`, `creator`, …) become multiple rows,
`idx` preserving authored order for deterministic serialization. In memory this is `MetadataMap` (key→ordered values) via
`fieldsToMap`/`mapToFields` (`core/domain.ts`). A separate **IA serializer** (not the storage layer) maps internal keys to IA wire
names (e.g. `licenseUrl`→`licenseurl`) and emits `{id}_meta.xml`/JSON; `{id}_files.xml` is generated from `file_revision` (current
set) and regenerated on any file change. Serializer key-map + reserved-metadata rules: **to pin in 0.2**.

### 6.4 Credentials & derive
`auth.api_keypair`: ias3 `access_key (unique)`, `secret_hash` (LOW compare), `secret_enc` (encrypted-at-rest, required for SigV2/V4
verification), `scopes[]`, `label?`, `last_used_at?`, `revoked_at?`. **Never** store the raw secret. The public TS shape
(`ApiKeypairPublic`) omits both `secret_hash` and `secret_enc`.
`items.derive_task`: `task_id (bigint)`, `cmd`, `item_id`, `module`, `module_version`, `input_revision?`, `status`, `attempts`,
`priority`, `resource_class`, `fencing_token?`, `lease_expires?`, `submittime`, `started_at?`, `finished_at?`, `error?` (mirrors IA
catalog rows). **A module must not publish against a replaced `input_revision`** — it checks the revision is still `current` (or its
recorded `input_revision`) before flipping the derivative's current pointer; otherwise it re-queues against the new input.
`items.takedown` (D27): item/URL-level darken without delete → HTTP 451 + audit; **not** auto-propagated to identical payloads
(content-wide exclusion is a separate, explicit action).

## 7. ias3 + IA API operation matrix (D22, D28) — *source-verified against `internetarchive` 5.12.1; full matrix in `docs/contract/ias3-operation-matrix.md`*

The authoritative per-endpoint matrix (host, method, path, headers, auth, query/body, response/error shape, tier, and which
`ia`/lib command needs it) is **`docs/contract/ias3-operation-matrix.md`**, every row cited to installed lib source. Summary of
what the drop-in **`ia` acceptance gate** actually requires (three brief assumptions were wrong — D28, verified by grep):

- **Auth: `LOW {access}:{secret}` is the ONLY scheme the client sends.** `internetarchive` builds **no** SigV2/V4 anywhere
  (whole-tree grep for `aws4|sigv|hmac|signature|boto` is empty; the only handler is `auth.S3Auth`, `auth.py:73`, plus
  `S3PostAuth` body creds for `/metadata` writes). ⇒ The `ia` gate requires only verifying `LOW` against `secret_hash`.
  **SigV2/V4 + `secret_enc` is a SEPARATE "non-`ia` S3 client" compat target, NOT part of the `ia` acceptance gate** — keep
  `secret_enc` in the schema (D24) but don't gate v1 `ia` compat on signature verification.
- **No multipart.** Every upload is a single `PUT` of the whole body to **hardcoded** `s3.us.archive.org/{id}/{key}`
  (`item.py:1360`) with a 503/`check_limit` retry loop. There is no `uploadId`/`partNumber` flow in the client path. Whole-file
  md5/sha1 verification stays a **server-side** integrity obligation (not visible in client traffic); ETag is not a substitute.
- **`/account/s3.php` is a human HTML page**, never called by the lib. Programmatic key issuance is
  **`/services/xauthn/?op=login`** (`config.py:54`), used by `ia configure`. Treat `/account/s3.php` as Tier-A HTML only.
- **`ia copy` IS an S3 copy:** `ia_copy.py` sends `x-amz-copy-source` + `x-amz-metadata-directive: REPLACE|COPY` (no signature).
  If `ia copy`/`ia move` are in-scope, the ias3 server must honor those two `x-amz-*` copy headers.

Request headers to accept on `PUT`: `x-archive-meta{NN}-{key}` (zero-padded 2-digit per-value index; key `_`→`--`; value wrapped
`uri(percent-encoded)` when non-ASCII/whitespace — `iarequest.py:145`, `utils.py:115`), `x-archive-auto-make-bucket`,
`x-archive-queue-derive` (sent only on the last file of a batch), `x-archive-size-hint`, `Content-MD5` (only on `--verify`/delete),
`x-archive-cascade-delete`. **Error shape on the compat surface = IA's form**, not ours: ias3 → S3 XML with `<Message>`/`<Resource>`
(`utils.py:290`); native JSON (`/metadata`, tasks, scrape) → a **bare `error` field**, NOT `{error:{code,message}}`. Session retries
`429,500,501,502,503,504`. `whoami`/`check_auth`/FTS are pinned to literal `https://archive.org` / `be-api.us.archive.org` (Tier-B
DNS map must keep real TLS on both `archive.org` and `s3.us.archive.org`; `secure=false` can't downgrade the pinned hosts).
Response bodies the lib only *reads* (not sends) are marked `[IA-docs]` in the matrix — confirm against a live `ia`↔IA capture before freeze.

## 8. Jobs & publication (D17′, D23) — *mechanics pinned; queue-tech details may refine in 0.2*

**Postgres is the system of record; the queue (BullMQ/Redis) only dispatches wake-ups.** A crash that loses Redis must lose no
work: every job's authoritative state is a Postgres row, and a reconciler can rebuild the queue from those rows alone.

**8.1 Enqueue = transactional outbox.** A job is created in the SAME DB transaction as the state change that warrants it (e.g.
"item uploaded" + "enqueue derive"), written to a `job`/outbox table, never by a best-effort publish to Redis. A relay reads the
outbox and notifies the queue; a lost notification is re-derived from `status='queued'` rows on the next sweep. Each job carries a
caller-supplied **deterministic `operation_key`** (unique); a retry of the same logical operation collides on it and is idempotent.

**8.2 Lease + fencing.** A worker claims a job by taking a time-bounded **lease** (`lease_expires`, `attempts++`) under
`SELECT … FOR UPDATE SKIP LOCKED`. The claim issues a monotonic **`fencing_token`** (e.g. a per-job sequence). Every external
side effect the worker performs (object write, current-pointer flip, publish) carries the token, and the resource rejects a write
bearing a token older than the last it accepted. So a worker whose lease expired and was superseded **cannot** complete a
late write over the new owner's — this is what makes lease expiry safe rather than a double-execution hazard.

**8.3 Lifecycle & retries.** `queued → leased → (completed | failed | canceled)`; `leased` past `lease_expires` is reclaimable.
Retry classification: **transient** (5xx/timeout/lock) → backoff + re-lease up to a cap; **permanent** (validation, 4xx, hostile
input per D25) → `failed` with a recorded reason, no blind retry. **Cancellation** sets an intent flag the worker checks at
checkpoints and before any publish; a canceled job must leave no half-published state.

**8.4 Publication = ordered, recoverable transaction (D23).** Strict order so a reader never sees an object that isn't there or a
row pointing into an unfinished object: **(1)** write bytes to a local single-writer segment/staging blob → **(2)** seal +
checksum (whole-object SHA-256) → **(3)** upload to object storage and verify the stored object's digest → **(4)** publish the
manifest → **(5)** expose rows (`web.capture.published=true` / ITEMS `file_revision.state='complete'` + current-pointer flip).
Never reference an offset into a non-`published` object (§3). The visibility flip (5) is the single commit point.

**8.5 Reconciliation jobs (idempotent, periodic).** Repair the gaps crashes leave between steps: **objects-without-rows** (orphan
uploads from a crash between 3 and 5) → GC or adopt; **rows-without-objects** (should be impossible given the order; if found →
quarantine + alert); **duplicate retries** → collapse on `operation_key`; **interrupted/unsealed segments** → re-seal or discard
by lease state; **expired leases** → requeue. Reconcilers must be safe to run repeatedly and concurrently with live workers.

## 9. Compatibility tiers & confined profile (D22, D30)
**v1 ships Tier A only. Tier B is designed here so Tier-A interfaces don't foreclose it, but is deferred to a post-v1
release (D30) — not built, not gated, not shipped in v1.**

- **Tier A (v1, default):** IA-compatible APIs on **operator-owned domains** — normal TLS, normal config. The `ia` CLI /
  `internetarchive` lib work when pointed at the instance by the mechanisms the client already supports (`general.host`
  for metadata/download/search; an explicit S3 endpoint override for uploads where the client allows it). The `ia`
  acceptance gate (§7, D28) runs entirely within Tier A: `LOW` auth, single-`PUT` uploads, IA-shaped errors. **This is
  the compatibility promise v1 makes and tests.**
- **Tier B (post-v1, opt-in confined profile):** unmodified `internetarchive`/`ia` uploads with **no client config at
  all**. A bundled container/netns maps `archive.org`, `s3.us.archive.org`, `web.archive.org` → the instance with a
  **profile-scoped** local CA (never machine-wide; never disable TLS verify). **Host-based routing** at ingress; signed
  host/path/query forwarded unchanged through signature verification (don't redirect signed uploads). **Backfill runs
  OUTSIDE the profile** (else `web.archive.org` loops into our own mirror → false provenance). Specified now; built later.
- Published "supported operations" = tested client versions × commands × endpoints × explicit exclusions. **v1's matrix
  is Tier A;** the Tier-B confined-profile row is marked "planned, post-v1."

## 10. Phase-0.5 executable acceptance suite (D20) — gates to pass before freeze
Against `fixtures/synth/` (+ adversarial additions): exact/nearest replay; captured-404 vs honest-404 (no live-web fallback);
revisit resolves to original payload; redirect replays; compressed-payload digest domain correct; private capture excluded from
anon CDX/replay; exact CDX projections + `fl`/`collapse`/`filter`/wildcard/paging; correct nearest-time selection (true UTC distance);
hostile-import rejection (zip bomb / traversal / remote-ref); and clean export→restore of a collection. Each gate is an
automated test in the engine it covers. **The unmodified-`ia`-through-the-confined-profile gate is deferred with Tier B
(D30) and is NOT part of the v1 freeze/acceptance gate;** the Tier-A `ia` acceptance (§7, `LOW` + single-`PUT`) is.

## 11. Cross-engine link (D13′) — finalized
The two engines cooperate over **versioned HTTP only** — no shared/private tables, no cross-schema reads (D13′). Shared
**storage** (the content-addressed blob store) is not a private table: both engines may reference a blob by its SHA-256.
Two links:

**11.1 ITEMS → WEB (a web upload triggers ingest).** When an item with `mediatype=web` gets a `.warc(.gz)`/`.wacz` file
revision that reaches `complete` (§8.4 step 5), ITEMS POSTs `POST {WEB}/internal/ingest` with
`{ operation_key, item_identifier, filename, blob_sha256, length, web_collection?, visibility, source:"items_upload" }`.
`operation_key` is derived deterministically from `(item_identifier, filename, revision)`, so a retry is idempotent
(§8.1). WEB reads the bytes **by content address** from the shared blob store, indexes captures into `web.capture`, and
returns `{ job_id }`. Replay/CDX of those captures is then served by WEB like any other capture. ITEMS stores only the
returned `job_id` as opaque provenance and never reads `web.*`.

**11.2 WEB → ITEMS (a sealed WARC is persisted as an item).** When WEB seals a WARC segment (native crawl or backfill),
it persists that segment as an ITEMS item through the **public ias3 API** (the same surface any S3 client uses — not a
private path), identifier `web-{web_collection}-{yyyymm}-{serial}`, `mediatype=web`. Storage, fixity, download, and
export then stay unified under ITEMS' blob/revision model (§6.2). The `web.storage_object.storage_key` and the item's
blob resolve to the **same content-addressed object** (shared storage), referenced from both engines' rows — never two
physical copies. WEB holds an ias3 keypair scoped to the `web-*` identifier namespace; ITEMS applies normal quota/fixity.

**11.3 Auth between engines.** Internal endpoints (`/internal/*`) require an AUTH-issued **service token** (§0), distinct
from end-user tokens, and are never exposed on the public ingress. ias3 calls from WEB use a normal scoped keypair. Both
directions validate signed tokens offline / via AUTH introspection — neither engine reads `auth.*` directly. A WEB-only
deployment (no ITEMS) therefore degrades cleanly: 11.1/11.2 are simply inactive; replay/CDX/backfill are self-contained.

---

### Changelog
- 0.1.0 (2026-11-11): first draft. §0–4 specified; §5–11 capture decided semantics, to deepen in 0.2. Not frozen.
- 0.2.0-draft (2026-11-12): §5 (replay) rewritten source-verified vs pywb 2.11.0 + companion `docs/contract/replay-security.md`
  (D29); §6 (ITEMS) aligned to shipped `schema.prisma`/`core` code; §7 (ias3) rewritten source-verified vs `internetarchive`
  5.12.1 + companion `docs/contract/ias3-operation-matrix.md` (D28: `LOW`-only gate, no multipart, `/account/s3.php` is HTML).
  §8 (jobs & publication) mechanics pinned (outbox/lease/fencing/publication-order/reconciliation). Still NOT frozen — §9–§11
  remain (§9/§11 partly gated on open questions); awaiting review.
- **1.0.0 (2026-11-12): FROZEN.** The three open scope questions resolved (D30): v1 = **Tier A compat only** (Tier B
  confined profile designed but deferred post-v1); **Postgres `web.capture` is the v1 live index** (OutbackCDX deferred);
  **Python-WEB / TS-ITEMS split confirmed**. §9 (tiers) rewritten to v1=Tier-A, §10 freeze-gate drops the Tier-B gate, §11
  (cross-engine link) finalized (internal ingest + ias3 persistence + service-token auth; WEB-only degrades cleanly). This is
  the authority parallel Phase-1 builders implement against; changes now require a version bump + review, not an inline edit.
