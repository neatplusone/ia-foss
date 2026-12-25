# Integrity & tamper-evidence for imported content (WEB engine)

> **Development notes.** Written while the project was built, with the assistance of AI coding
> agents for planning and review. They record how this part was designed; commands assume the original
> dev container. The code and `docs/CONTRACT.md` are the current reference.

**Status:** design + one implemented slice (fixity verification) · 2026-11-12
**Scope:** the WEB (wayback) engine. The ITEMS engine has its own per-revision checksum set
(`docs/design/items-import.md` / CONTRACT §6.2) and is only referenced here for contrast.
**Authority:** CONTRACT.md §1 (digest byte-domains), §2 (four-identity model), §5 (replay digest
verify), §8 (publication order / whole-object fixity). This doc does not change the frozen CONTRACT;
it specifies how its existing primitives add up to tamper-evidence and what a signed layer would add.

---

## 0. The user's question, answered plainly

> *"If I import from archive.org or elsewhere, any way to have a tampering check after it got
> imported? (watermark / checksum / crypto)?"*

Yes — and most of it already exists. But "tampering check" is three different questions, and a
checksum only answers two of them. Being precise here matters, because a checksum presented as proof
of authenticity is a false sense of security.

| Threat | Question | What catches it |
|---|---|---|
| **(a) Transit integrity** | Did the bytes arrive intact (no corruption/MITM mangling on the wire)? | A checksum **computed at the source** and re-checked after download. We get a weak form free: CDX advertises a SHA-1 per capture, and ingest compares it (§2). |
| **(b) Source authenticity** | Is this really what archive.org served, and did *this operator* vouch for it? | **Only a signature.** A checksum cannot do this — see §4. |
| **(c) At-rest tamper-evidence** | Have the stored bytes changed since we imported them (disk rot, a tampered object store, an insider edit)? | A **recorded digest + scheduled re-verify**. This is the slice built here (`fixity.py`). |

**Why not a watermark.** A watermark *mutates the content* to embed a mark. For archival bytes that
is exactly wrong: the whole value of an archive is that `/image.png` replays as the **identical
bytes** that were captured — same SHA-1 as the CDX row, same `WARC-Payload-Digest`, byte-for-byte.
Altering those bytes to carry a watermark would break every digest in the system (CDX lookup, revisit
dedup, replay verification) and corrupt the evidentiary record. The correct archival tools are
*detached* from the content: a **checksum** (detect change) and a **signature over that checksum**
(prove who vouched for it). They sit beside the bytes and leave them pristine.

---

## 1. What the existing design already gives you (tamper-evidence for free)

IA-FOSS is content-addressed, and content-addressing *is* a tamper-evidence primitive: an object's
name is a digest of its bytes, so bytes that change no longer match their address. The pieces:

1. **Content-addressed payloads (CONTRACT §2, §3; `models.Payload`).** Every stored payload is keyed
   by **hex SHA-256 + length** — the "verified payload equality / content address" identity (D14′).
   Two captures with identical bytes share one `web.payload` row; bytes that differ by a single bit
   get a different SHA-256 and cannot masquerade as the original.

2. **The four-digest model (CONTRACT §2) keeps the right things separate.** capture ≠ payload ≠
   storage ≠ checkpoint. In particular **storage integrity** is a *whole-object* SHA-256 over each
   immutable WARC segment (`storage_object.object_sha256`, computed by `ingest._whole_object`),
   distinct from the per-payload content address. So we can verify at two granularities: "is this one
   payload intact?" (per-capture fixity, built here) and "is this whole WARC file intact?"
   (whole-object digest, recorded at ingest).

3. **CDX `digest` as an import-time transit check (CONTRACT §1, §4).** The upstream CDX row carries a
   bare base32 **SHA-1** of the payload. On import, `ingest.ingest_warc` recomputes the SHA-1 of the
   entity body and, when the WARC advertises `WARC-Payload-Digest`, compares them; a mismatch is
   recorded in `IngestStats.discrepancies` (and, for revisit reuse, the advertised SHA-1 **must**
   match the original before the stored payload is reused — CONTRACT §2, `_resolve_revisit`). This is
   the weak transit check of threat (a): it detects corruption between a *CDX that we trust* and the
   bytes we fetched — but see §4 for why it does **not** authenticate archive.org itself.

4. **WARC `WARC-Payload-Digest` (CONTRACT §1 payload byte-domain).** The payload digest covers the
   HTTP **entity body** transfer-decoded with content-encoding **preserved** (gzip stays gzipped).
   `ingest._read_entity_body` is deliberate about this (it never calls `content_stream()`, which would
   also strip content-encoding). Every integrity check in the engine hashes this exact byte-domain, so
   they are mutually consistent.

5. **Replay-time digest verification (CONTRACT §5; `replay.read_identity`).** When a capture is
   served, replay recomputes `sha1_b32(body)` and compares it to the recorded `payload.sha1_b32`; a
   mismatch raises `CorruptStore` → HTTP 500 rather than serving altered bytes. For a `revisit` it
   resolves `refers_to_capture_id` to the payload-bearing original and verifies *that*. So tampering
   is already caught **at read time, for anything actually served**.

6. **Publication order makes the digests trustworthy (CONTRACT §8.4).** Bytes are written → sealed +
   whole-object checksummed → uploaded + verified → manifest published → rows exposed. Nothing is
   referenced by offset until its storage object is `published`, so a digest never points into a
   half-written object.

7. **Provenance headers (CONTRACT §3 `provenance`, D31).** Backfill records where bytes came from
   (`WARC-Source-URI`, `X-Archive-Source` → `web.capture.provenance`). Provenance is *attribution*,
   not proof — it is self-asserted metadata, not a signature (§4).

**The gap.** (5) only fires for captures that are *served*. Nothing re-checks cold storage that no one
has replayed lately — the classic bit-rot / silent-tamper window. And none of (1)–(7) authenticates
the **source**: they all trust whatever digest was recorded at import.

---

## 2. Built here: at-rest fixity verification (`services/web/ia_foss_web/fixity.py`)

Closes gap (5)→cold-storage for threat **(c)**. An out-of-band sweep that recomputes each stored
capture's payload digest from the WARC bytes on disk and compares it to the recorded digest.

- **Reuses replay's exact convention.** Body via `ingest._read_entity_body` (CONTRACT §1 byte-domain),
  hashed with `ids.sha1_b32` **and** `ids.sha256_hex` (the content address). No new digest is invented
  — the whole point is that fixity, ingest, and replay agree bit-for-bit.
- **Reports, never raises.** Replay verifies one capture and raises on mismatch (fail-closed at read
  time). Fixity verifies a *batch* and returns a `FixitySummary` so an operator gets an inventory of
  what drifted instead of a single exception.
- **API:**
  - `verify_record(store, storage_key, offset, length, *, expected_sha1_b32=, expected_sha256=)` —
    pure, no DB; the core recompute-and-compare over one stored WARC record.
  - `verify_capture(session, store, capture)` — pulls the expected digest from the shared
    `web.payload` row; for a `revisit` follows `refers_to_capture_id` to the payload-bearing original
    (same closure replay uses).
  - `verify_all(session, store, …)` — batch sweep (optionally scoped to a collection); aggregates
    into `FixitySummary` (`ok` / `mismatched` / `unreadable` / `skipped`, `.failures`, `.clean`).
  - `python -m ia_foss_web.fixity [--collection SLUG] [--include-revisits]` — thin CLI; exits 1 if
    anything mismatched or was unreadable.
- **Result states:** `OK` (matches), `MISMATCH` (bytes changed → tamper/corruption), `UNREADABLE`
  (store read failed / short read), `SKIPPED` (no recorded digest, or dangling revisit).

**Where it plugs in.**
- *On demand / CI:* the CLI, for an operator who wants to audit after an import or a storage migration.
- *Scheduled (recommended, Phase 2+):* a periodic reconciliation job (CONTRACT §8.5 already defines a
  home for idempotent periodic repair jobs) runs `verify_all` over a rolling window and alerts on any
  `failures`. This is the "scheduled re-verify" that turns a one-time import check into continuous
  tamper-evidence. Not wired to a scheduler here (no queue in this slice) — the function + CLI are the
  mechanism; the cron/worker wiring is a Phase-2 reconciler task.
- *Verify endpoint shape (proposed, not built):* `GET /internal/fixity?collection=&limit=` →
  `FixitySummary.as_dict()` for an admin dashboard, behind the `/internal/*` service-token auth
  (CONTRACT §11.3), never on the public ingress.

**Honest limits of this slice.** It proves *bytes unchanged since we stored them*. It cannot tell you
the bytes were authentic **when** we stored them — if a tampered source fed us bad bytes, ingest
recorded their digest and fixity will forever call them "OK." That is threat (b), and it needs §4.

---

## 3. Also missing (designed, not built here): at-rest, batch-level

**Whole-object fixity sweep.** `storage_object.object_sha256` already records a whole-WARC digest at
ingest; a sibling to `verify_all` that re-reads each segment and re-hashes it would detect corruption
of a segment that the per-capture check misses (e.g. damage in WARC framing between records, or a
segment truncation). Cheap to add on top of `WarcStore` with a streaming read; left out of this slice
to keep it bounded. Recommended as the second fixity function.

---

## 4. The real gap: source authenticity & non-repudiation (needs crypto)

Everything above trusts the digest recorded at import. That is fine against disk rot and an honest
source, and it is **worthless** against a dishonest or impersonated source:

- A checksum we compute ourselves only says "these bytes equal the bytes we already had." It is a
  consistency check against *our own record*, not against reality.
- The CDX SHA-1 (§1.3) is advertised **by the same server that serves the bytes.** If archive.org
  (or a hostile mirror, or a MITM with a forged TLS cert) serves altered bytes *and* an altered CDX
  digest for them, our import-time comparison passes. SHA-1 is also collision-prone (SHAttered, 2017),
  so it is a lookup/compat identity, not a security digest — our SHA-256 content address is the one to
  trust for integrity, but it still only pins *what we received*.
- Provenance headers (§1.7) are self-asserted strings. Anyone can write `X-Archive-Source:
  web.archive.org` into a WARC.

**To get source authenticity + non-repudiation you need a signature over an independently-trusted
digest.** Two layers, in increasing strength:

### 4a. Operator-signed fixity manifest (recommended default to add)

At import time, the operator builds a **manifest** — a canonical, sorted list of
`{ capture_id / url+timestamp → sha256, length }` for the batch (or a **Merkle root** over those
leaves for a compact commitment) — and **signs it with an Ed25519 keypair** the operator controls.
The manifest + signature + public key are stored beside the import (a new `web.import_manifest` row,
or a sidecar object in the segment's storage prefix).

What this buys:
- **Non-repudiation / operator vouching.** Anyone (another IA-FOSS instance importing *from us*, or
  an auditor) can verify the signature with the operator's published public key and know **this
  operator asserts these exact bytes** at this time. Tampering at rest now fails signature check, not
  just a self-comparison.
- **Inter-instance trust (D31 "import from elsewhere").** When instance B imports from instance A, B
  verifies A's manifest signature against A's known public key — turning "I trust the bytes because I
  re-hashed them" into "I trust the bytes because A, whom I chose to trust, signed them." That is the
  actual answer to *"import from another IA-FOSS instance and detect tampering."*
- **Merkle option** lets a verifier check one capture against the signed root with a small proof,
  without the whole manifest.

What it does **not** buy: it still does not make *archive.org* vouch for anything. It authenticates
**our operator's assertion**, not the original source. True upstream authenticity would require IA
itself to sign its captures (it does not), so operator-signing is the strongest honest option.

**Why it is designed, not built here.** It needs an Ed25519 implementation. `cryptography` is **not
installed** in the dev container's app venv (verified: `pip show cryptography` → not found; no `pynacl`
either), and the brief forbids adding a dependency. So the signed-manifest layer is specified here and
deferred until `cryptography` (or `pynacl`) is an agreed dependency. The checksum/fixity slice (§2)
is dependency-free and ships now. **Decision for the user:** approve adding `cryptography` (Ed25519)
to the WEB venv to implement the signed-manifest layer? It is a small, ubiquitous, well-audited dep.

Proposed shape once the dep exists (no code yet):
```
fixity.build_manifest(session, collection|import_job) -> {version, created_at, algo:"sha256",
    leaves:[{url, timestamp, sha256, length}], merkle_root}
sign_manifest(manifest, ed25519_private_key) -> {manifest, sig, pubkey, key_id}
verify_manifest(signed, trusted_pubkey) -> bool   # signature valid AND, on a full sweep, bytes match
```
Key management: operator keypair generated once, private key held by the operator (env/secrets, never
in the DB), public key published (a `/.well-known/ia-foss-pubkey` or a `web.operator_key` row) so
importers can pin it. Key rotation = new `key_id`; old signatures stay verifiable against the old key.

### 4b. Transparency log / append-only Merkle tree (sketch — do not build)

For the strongest "nobody edited history, not even the operator" property: append each import
manifest's Merkle root to an **append-only transparency log** (a Merkle tree of roots, à la
Certificate Transparency / Sigstore Rekor). Verifiers check an inclusion proof + a consistency proof
between two signed tree heads, so even the operator cannot silently rewrite a past import without
detection. This is real infrastructure (a log service, witnesses, monitors) and is well beyond v1 —
noted so the §4a manifest format can leave room for a `log_entry` reference later. Not built.

---

## 5. Recommendation (concrete default)

1. **Keep** the content-addressed SHA-256 storage + four-digest model + replay-time verify + import-time
   CDX/`WARC-Payload-Digest` comparison that already exist — they are sound and cover threats (a, weak)
   and (c, at read time).
2. **Add** scheduled at-rest fixity (the `fixity.py` slice built here) as a periodic reconciler
   (CONTRACT §8.5) + an `/internal/fixity` admin view — this is the continuous at-rest tamper-evidence
   the user asked for, and it is dependency-free.
3. **Add, once `cryptography` is approved,** an **Ed25519-signed fixity manifest per import batch**
   (§4a) — the piece that makes "import from archive.org or another instance and detect tampering"
   actually provable and non-repudiable, and the natural trust primitive for instance-to-instance
   import (D31).
4. **Do not** use watermarking (it corrupts the archival bytes and every digest that depends on them).
5. **Defer** the transparency-log layer (§4b) to post-v1; leave a `log_entry` slot in the manifest.

One-line summary for the user: *you already get "did the bytes change since import?" for free from
content-addressing, and this change adds a command/sweep to check it on demand or on a schedule; to
also prove "this is genuinely what was served and our operator vouches for it" we add a small
Ed25519-signed manifest — which needs one new (standard, well-audited) crypto library we'd ask you to
approve. A watermark is the wrong tool and we deliberately don't use it.*
