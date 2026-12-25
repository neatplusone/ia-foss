# Design: ITEMS instance-to-instance import

> **Development notes.** Written while the project was built, with the assistance of AI coding
> agents for planning and review. They record how this part was designed; commands assume the original
> dev container. The code and `docs/CONTRACT.md` are the current reference.

**Status:** first slice (implemented) · **Owner:** ITEMS engine (TS) · Updated 2026-11-12

Pull an item — its metadata and files — from a remote IA-FOSS or archive.org-compatible
instance into this ITEMS engine, using only the remote's **public read APIs**, and land it
through the existing repo + content-addressed blob store so it is then served by our own
`/metadata`, `/download`, `/advancedsearch.php`, and `/details`.

The point of IA compatibility (CONTRACT §6/§7) is that **another IA-FOSS instance and
archive.org expose the same read APIs**, so one importer serves both. This is read-path reuse:
no new wire surface is invented, and nothing here changes the frozen CONTRACT.

## 1. Remote APIs consumed (read-only, public)

| Call | Method / path | Used for |
|---|---|---|
| Metadata | `GET {remote}/metadata/{identifier}` | item metadata + the file list (names, md5/sha1/size/format) |
| File bytes | `GET {remote}/download/{identifier}/{filename}` | the raw bytes of each file |
| Enumerate (optional) | `GET {remote}/advancedsearch.php?q=…&fl[]=identifier&output=json&rows=N` | discover identifiers to import |

These are exactly the shapes this repo already produces (`apps/api/src/routes/metadata.ts`
`serializeItemMetadata`, `routes/download.ts`, `routes/search.ts`) and already consumes on the
web side (`apps/web/app/lib/api.ts` `fetchItem`/`fetchSearch`). archive.org returns the same
`{ metadata, files, files_count, item_size, … }` for `/metadata` and
`{ response: { numFound, docs } }` for `/advancedsearch.php`.

**`/metadata` response we rely on** (only these fields are load-bearing):

```jsonc
{
  "metadata": { "identifier": "...", "mediatype": "texts", "title": "...", "subject": ["a","b"], ... },
  "files": [
    { "name": "x.pdf", "source": "original", "format": "Text PDF",
      "size": "2048", "md5": "<hex>", "sha1": "<hex>", "crc32": "<hex>", "mtime": "..." }
  ],
  "is_dark": false
}
```

Metadata values are scalar when single-valued and an array when multivalued (IA convention; our
serializer does the same via `flattenMetadata`). Byte sizes are strings (CONTRACT §1 big-ints).
`md5`/`sha1` are **hex** (CONTRACT §1 digest encodings; ias3/`/metadata` surface).

## 2. Import flow

For one item (`ingestRemoteItem` in `apps/api/src/import/remote-items.ts`):

1. **Fetch metadata** — `client.getMetadata(identifier)`. An empty body (`{}`, IA's answer for an
   absent or anon-invisible item) is a hard error; the item is not importable anonymously.
   What to keep is decided by `planImport` in `apps/api/src/import/iaImport.ts`: the SAME function
   the web `/import` page uses, so the operator command and the page store the same thing and
   cannot drift apart (they did until 2026-11-21: the command kept `curation`, which carries a
   staff email address, copied the torrent, and dropped every file's title and length).
2. **ensureItem** — create (or merge into) the local item with `createIfAbsent: true`, carrying
   the remote metadata plus provenance keys (§4), under the identifier that was ASKED for (never
   one the source's document claims). `mediatype` comes from the remote metadata (`data`
   fallback). `identifier` and `mediatype` are not copied as free-form metadata rows (they are
   columns). Keys that describe the source's own accounts and bookkeeping are dropped
   (`uploader`, `curation`, `scanner` and the rest of `DROP_KEYS`), and bare email addresses are
   removed from the remaining values unless the caller turns that off.
3. **Select files** — all `files[]` except what the source generates about the item rather than
   holds as content: `{id}_meta.xml`, `{id}_files.xml`, `{id}_meta.sqlite`, `{id}_reviews.xml`,
   `{id}_archive.torrent`, and anything marked `source: "metadata"` (CONTRACT §6.2/§6.3: these
   are *serializations* of the item, regenerated on read). A name with a `.` or `..` path part
   is skipped. A caller may pass an explicit `filenames` subset.
4. **Per file** (bounded concurrency, §6):
   a. **Idempotency check** — if the local item already has a *current* revision for this filename
      whose md5 (and sha1, when advertised) equals the remote's, **skip** it (no refetch, no new
      revision). This is what makes re-import idempotent and gives crash-resume for free.
   b. **Fetch bytes** — `client.getFile(identifier, filename)` → a Node `Readable`.
   c. **Seal + hash** — `blobStore.put(stream)` stages the stream, hashes md5/sha1/sha256 over the
      stored bytes (CONTRACT §1 payload byte-domain, as-received), and seals at the content address
      `blobs/<ab>/<cd>/<sha256>`.
   d. **Verify digest** (§3) — compare the computed md5/sha1 to the remote-advertised md5/sha1. On
      mismatch, **reject** the file (do not create a revision) and record it in the report.
   e. **putFileRevision** — on match (or when the remote advertised no digest to check), record a
      new file revision and flip the current pointer (CONTRACT §6.2, D24). `source`, `format`,
      `mtime` are carried from the remote file entry (`source` is `original` only when the source
      says so; everything else is a `derivative`), together with the allow-listed per-file
      details in `apps/api/src/repo/fileMeta.ts` (`title`, `track`, `length`, `artist`, `album`,
      `creator`, `bitrate`, `height`, `width`, `rotation`, `original`). The audio player needs
      them: track names, performers, lengths, and which upload a copy or a waveform was made from.
5. **Report** — return an `ImportReport` (per-file `imported` / `skipped` / `rejected` /
   `unverified-imported`, with expected vs actual digests for rejects).

Enumerate-then-ingest: `client.searchIdentifiers(q)` yields identifiers; the operator loops
`ingestRemoteItem` over them. Each item is independent (its own report), so a failure on one does
not abort the batch.

## 3. Digest verification (tamper-evidence)

The blob store computes md5/sha1/sha256 while streaming (`storage/blobStore.ts`). After `put`, the
importer compares the computed **md5 and sha1** to what the remote `/metadata` advertised:

- Both advertised and matching → `imported`.
- Advertised and **not** matching → `rejected`; no file revision is created, and the report carries
  `{ expected, actual }`. The item's served file list is unchanged for that name.
- Remote advertised neither md5 nor sha1 → `unverified-imported`, flagged in the report (we cannot
  attest to bytes the source never attested to; the operator sees which files these were).

**Note on "before sealing".** The store hashes *as it writes* (single streaming pass — correct for
large files), so a mismatched blob is physically sealed at its true content address but is **never
referenced** by a revision. A content-addressed, unreferenced blob is exactly the
`objects-without-rows` orphan that reconciliation GCs (CONTRACT §8.5); it is inert (no logical file,
no `/metadata` entry, no `/download` route). This is the honest realization of "verify before
accept" given a streaming, content-addressed store: we never buffer a whole file in memory just to
reject it, and the stray blob is harmless and collectible. A truncated or tampered mid-stream
download is caught the same way — the computed digest won't match.

## 4. Provenance

Imported items record where they came from, as item-level metadata (so it round-trips through
`/metadata` and is visible to operators and downstream importers):

- `x-archive-source` = the remote base URL (e.g. `https://archive.org`).
- `x-archive-source-identifier` = the original identifier at the source.

These keys are namespaced to avoid clobbering the source's own metadata (copied except for the keys §2 drops),
and they intentionally echo IA's `x-archive-*` header family. They make a re-import detectable and
let a chain of mirrors be traced. (A future, stronger provenance record — signed source digest
manifests — is the tamper-evidence agent's concern; this slice records the plain facts.)

## 5. Idempotency / resume

The system of record is the repo (CONTRACT §8). Import carries **no separate checkpoint table** in
this slice; idempotency is derived from state already in the repo:

- Re-running `ingestRemoteItem` for an item that is fully imported does nothing (every file skips on
  the digest match in 2.4a) — **no duplicate revisions**.
- A crash mid-import re-runs from the top: done files skip, the interrupted/remaining files import.
- `ensureItem` merges metadata idempotently (provided keys are replaced, not appended).
- A file skipped as already present still gets its missing `mtime` and per-file details filled in
  (never overwritten, no bytes fetched), so re-running the command repairs an item imported
  before those were kept.
- A re-run also removes a dropped key (`curation`, `scanner`, …) that an older run left on the
  item, but only when the item came from this source and the stored value is word for word what
  the source says now: a value somebody wrote here is never touched.
- A re-run does NOT delete files an older run copied and a current one would skip (the torrent).

Derived files (thumbnails, text, waveforms) are not started by the operator command. The web
`/import` page starts them, and only once an import has ended with every file here; an import
that stopped part-way starts none until it is run again to its end (`itemImportJobs.ts`).

This is weaker than CONTRACT §2.5's per-record import checkpoint (source cursor + per-record state),
which is the right home for *large* backfills; it is deliberately out of scope for a bounded,
item-at-a-time slice. The digest-skip is a correct, if coarser, resume primitive.

## 6. Failure handling & politeness

The client (`RemoteItemsClient`) is the one place network policy lives:

- **Timeout** — per request via `AbortController` (default 30s); a hung remote fails fast.
- **Retry/backoff** — network errors and `429` / `5xx` retry with exponential backoff (default 3
  attempts), honoring `Retry-After` when present. `4xx` (other than 429) do not retry.
- **Concurrency** — file fetches within an item run through a bounded pool (default **2**, matching
  the backfill politeness concurrency in D31). Distinct filenames touch distinct file entries and
  distinct per-file revision counters, so concurrent `putFileRevision` calls do not race.
- **User-Agent** — a generic client name; never the operator's identity.
- **Partial downloads** — no byte-range resume in this slice; a failed stream re-fetches the whole
  file on retry, and a truncated body is caught by digest verification (§3), never silently stored.

## 7. Out of scope for this slice

- **Auth / private items.** Only anonymously-public items import. Passing a remote keypair to read
  private/dark items is a later addition (the client already centralizes request building).
- **WEB / WARC web-capture import.** Ingesting web captures into the WEB engine (`web.*`,
  replay/CDX) is a separate Python concern; CONTRACT §11.1 defines how an uploaded `.warc` item
  triggers WEB ingest. A `mediatype=web` item's `.warc.gz` *file* still imports here as bytes, but
  wiring the WEB ingest trigger is not part of this slice.
- **A network-exposed import route.** Importing is an operator action, so this slice ships a
  function + a CLI (`apps/api/scripts/import-items.ts`), not a public endpoint. Promoting it to an
  **authenticated admin route** later is a thin wrapper: register `POST /admin/import` behind an
  AUTH service token (CONTRACT §11.3), take `{ sourceBaseUrl, identifier(s) }`, and call
  `ingestRemoteItem` with the server's `deps.repo` / `deps.blobStore`. The function is already
  shaped for that (it takes the same `deps` the routes use).
- **Tier-B confined profile** (CONTRACT §9) and **derive** of imported originals.
- **Per-record import checkpoint table** (CONTRACT §2.5) — see §5.

## 8. Code map

- `apps/api/src/import/remote-items.ts` — `RemoteItemsClient` (pure, injectable `fetch`) +
  `ingestRemoteItem(deps, options)` + `ImportReport` types.
- `apps/api/src/import/remote-items.test.ts` — fake-`fetch` tests: successful import (metadata + 2
  files → repo + blob), digest-mismatch rejection, idempotent re-import, sidecar filtering,
  provenance, unverified import, retry/backoff.
- `apps/api/scripts/import-items.ts` — operator CLI (Prisma repo + persistent blob store), mirrors
  `scripts/seed.ts`.
