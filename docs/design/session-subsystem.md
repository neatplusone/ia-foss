# PLAN — Web session / account subsystem (Phase 6)

> **Development notes.** Written while the project was built, with the assistance of AI coding
> agents for planning and review. They record how this part was designed; commands assume the original
> dev container. The code and `docs/CONTRACT.md` are the current reference.

**Status:** design draft · 2026-11-12
**Target posture:** PUBLIC open-registration primary; closed self-host as an `IA_MODE` toggle layered on top.
**Scope:** the ITEMS/app session plane only (WEB-engine private-replay capabilities are a separate mechanism, CONTRACT §5/D29 — out of scope here, touched only where the cookie-origin rule forces it).

This is a **planning artifact**. No source was edited; every "today" claim below is cited to a file:line I read.

---

## 0. What already exists (investigation results, cited)

The groundwork is much further along than the stubs suggest — the schema was pre-built for Better-Auth and already migrated.

- **Auth data model is already in Prisma and already migrated.** `packages/db/prisma/schema.prisma:22-155` carries `User`, `Session`, `Account`, `Verification`, `Org`, `Membership`, `ApiKeypair`, plus `Quota` (items schema, `schema.prisma:371-382`) and `AuditLog` (`:384-396`). The header literally reads `// AUTH schema (Better Auth compatible + tenancy)` (`schema.prisma:23`). The field names on `User/Session/Account/Verification` are the exact ones Better-Auth's Prisma adapter expects (`Session.token/expiresAt/ipAddress/userAgent` `:57-63`; `Account.accountId/providerId/password/accessToken/idToken/...` `:74-85`; `Verification.identifier/value/expiresAt` `:97-100`). These tables are live: `packages/db/prisma/migrations/20261112083940_init/migration.sql:32-127` creates `auth.user/session/account/verification/org/membership/api_keypair`.
- **Better-Auth is NOT yet an npm dependency.** Absent from `pnpm-lock.yaml` and `node_modules` (grep empty). `apps/web/package.json` deps = next/react/lucide only; `apps/api/package.json` = fastify/zod/@ia-foss/*. No auth/CSRF/cookie/rate-limit/mailer/KDF libs installed anywhere (lockfile grep for `argon2|scrypt|bcrypt|rate-limit|csrf|@fastify/cookie|nodemailer|jose|oslo` is empty; only Fastify's internal `cookie@2.0.2` transitive).
- **The only auth today is the ias3 LOW keypair.** `apps/api/src/ias3/auth.ts:49-51` defines `interface KeypairVerifier { verify(accessKey, secretKey): Promise<VerifyResult> }`; `:72-95` is `InMemoryKeypairVerifier` (test/dev double). `VerifyResult` (`:39-41`) returns `{ accessKey, scopes, label }` — **no `userId`** (the central gap, see §2/§3). `LOW` parsing is `parseLowAuthorization` (`:23-31`). Secret hashing is a **placeholder SHA-256** (`hashSecretSha256`, `:59-61`) with an inline note that production should use Argon2id. The verifier is wired as a pluggable dep: `apps/api/src/deps.ts:12-16`, defaulted in `apps/api/src/server.ts:38` (`new InMemoryKeypairVerifier()`), consumed by ias3 (`routes/ias3.ts:175,188`), metadata (`routes/metadata.ts:38,75`), download (`routes/download.ts:29`).
- **ias3 surface** (`apps/api/src/routes/ias3.ts`): `PUT /:identifier` (make-bucket `:44`), `PUT /:identifier/*` (upload `:45`), `GET` (`:46`), `DELETE` (`:47`). Writes require a verified keypair (`requireVerifiedAuth` `:172-178`). GET is `optionalVerifiedAuth` (`:180-191`) and gates private items only by *presence* of any valid keypair: `if (item.visibility !== 'public' && !auth) throw accessDenied` (`:121-123`). **Creation does not record an owner** — `ensureItem` is called without `createdById` (`:65,82-86`).
- **Config / `IA_MODE`** (`packages/core/src/config.ts`): `loadConfig` reads `IA_MODE` (`:167`), defaults `self-host`. `defaultFeatures` (`:75-97`) gates `openRegistration/anonymousUploads/anonymousCrawls/moderationQueue/takedowns/virusScan/rateLimiting` — public mode flips `openRegistration:true, moderationQueue:true, takedowns:true, rateLimiting:true` (`:76-86`); self-host all-false (`:88-96`). Quotas (`QuotaConfig` `:28-35`): `maxStorageBytesPerUser/maxUploadBytes/maxCrawlPagesPerJob/maxConcurrentJobsPerUser` from `IA_QUOTA_*` (`:186-191`, `.env.example:60-64`). `authSecret` (`:67`) is required `min(32)` (`IA_AUTH_SECRET`, `.env.example:19-20`). `validateConfig` already enforces the 3-distinct-origins rule (`:118-160`) — public mode errors if app/replay/download share a site.
- **Web app is stubs.** `apps/web/app/login/page.tsx` and `signup/page.tsx` are client-only forms that *never transmit a password* and report "accounts aren't enabled yet" (`login:24`, `signup:41`). `upload/page.tsx` is doc-only; the "Upload from your browser … needs a signed-in account (Phase 6)" card is inert (`upload:49-63`). The app calls engines **server-side only** via `apps/web/app/lib/api.ts` (`:1-5` "run in the Next server … never from the browser"). No `app/api/*` route handlers exist; no `middleware.ts`; `next.config.mjs` has no rewrites/proxy (`:1-11`). Layout is `force-dynamic` and reads env per-request (`layout.tsx:9`), so server-side session reads are viable. Header nav already links `/signup`,`/login`,`/upload` (`components/SiteHeader.tsx:111-125`) — client component, receives data as props.
- **Search is anonymous-only, public+active.** `apps/api/src/routes/search.ts:13-15` ("Auth-scoped visibility … is deferred; v1 search is anonymous-only"). The repo hard-codes `WHERE visibility='public' AND state='active'` in every path: Prisma browse `repo/prisma.ts:123`, full-text CTE `:200-201`, downloads `:256-257`; in-memory `repo/memory.ts:44`. `search(query)` takes no caller identity (`repo/types.ts:118`). `StoredItem` (`repo/types.ts:34-43`) does **not** carry `createdById`, and neither repo surfaces/sets it.
- **Dev infra is ready for this:** `deploy/compose/docker-compose.yml` already runs **Mailpit** (`:64-69`, SMTP `127.0.0.1:1025`, UI `:8025`) for email-verification testing, plus Postgres/Redis/Garage/pywb.
- **Three production origins (D32, CONTRACT §5):** items UI (the Next app) on the apex `{host}`; Wayback UI on `web.{host}`; replay + download on two further distinct sites; ias3 on `s3.{host}` (a *subdomain of the apex*, i.e. same eTLD+1 as the app). Dev collapses app=:3000, ITEMS api/replay/download=:8080–8090 (`.env.example:8-17,50-58`).

**Net:** Phase 6 is **wiring, not schema design**. The models, migration, config flags, quota table, roles enum, and the keypair interface-seam already exist. The work is: install+configure Better-Auth against the existing tables, build the UI flows, add a DB-backed keypair verifier that returns a user, bridge session→keypair for browser upload, and thread a caller principal through authz.

---

## 1. Goal + observable acceptance criteria

**Goal:** a public, open-registration instance where a visitor self-registers, verifies email, is issued a personal ias3 keypair, uploads files from the browser, and manages private/unlisted/public items — with the identical codebase collapsing to a closed single-operator instance under `IA_MODE=self-host`. All existing `ia`-CLI/compat behaviour and tests stay green.

**Acceptance criteria (each is a concrete, checkable outcome):**

1. **Signup → verify → session.** With `IA_MODE=public`, POST to `/api/auth/sign-up/email` creates an `auth.user` row (`emailVerified=false`), sends a verification mail that lands in Mailpit (`:8025`); clicking the link flips `emailVerified=true`; a session cookie is then set and `/api/auth/get-session` returns the user. With `IA_MODE=self-host`, the same signup endpoint returns 403 (registration closed) unless the operator seeded the account.
2. **Keypair issuance.** Immediately after first verified login (or at signup), the user has exactly one active `auth.api_keypair` row with their `userId`, a random `accessKey`, an Argon2id `secretHash`, and an AES-GCM `secretEnc`. The raw secret is shown to the user **once** (account page) and is never stored in plaintext nor logged.
3. **Browser upload works and attributes ownership.** A signed-in user picks a file + metadata in `/upload`, submits, and the item appears at `/details/{id}` and in `/search`. The created `items.item.createdById` equals the uploader's `userId`. The browser DevTools network tab shows the multipart POST going **only to the app origin** — never a request carrying the ias3 secret from the browser.
4. **Private item is invisible to anon.** A user creates a `visibility=private` item. An anonymous `/advancedsearch.php` and `/metadata/{id}` and `/download/{id}/{file}` and ias3 `GET` all behave as if it does not exist / 403; the **owner** (session on app, or their keypair on ias3) sees it; a *different* non-admin user does **not**. (Closes the current "any valid keypair reads any private item" gap, `ias3.ts:121`.)
5. **Unlisted item is direct-link only.** A `visibility=unlisted` item is fetchable at its `/details/{id}` and `/download` URL by anyone but never appears in `/advancedsearch.php` results for anyone but the owner/mod.
6. **Quota enforced (public).** With `IA_QUOTA_STORAGE_BYTES` set, an upload that would push the user over their storage ceiling is rejected before bytes are committed, with a clear error; under `self-host` (quota 0 = unlimited) it is allowed.
7. **Registration policy honored.** `openRegistration=false` ⇒ the signup UI and endpoint both refuse; `anonymousUploads=false` (both modes, `config.ts:80,91`) ⇒ an unauthenticated browser upload is refused.
8. **Moderation/takedown.** A moderator can darken an item → it returns **451** on the compat surfaces with an audit row (`items.takedown` + `items.audit_log`), per CONTRACT §6.4/D27.
9. **Compat regression-free.** The full existing suite stays green (apps/api 133, core, apps/web) and a raw `ia`/curl `LOW` upload still works unchanged.

---

## 2. Architecture decision

### Recommendation: **Better-Auth**, mounted in the **Next.js app-router**, backed by the existing shared Prisma `auth.*` schema; browser uploads go through a **same-origin Next route handler that proxies to the ias3 surface server-side**.

**Why Better-Auth (not an alternative).** The repo already committed to it: the schema is Better-Auth-shaped and migrated (`schema.prisma:23`; §0), and the original plan picked Better-Auth. It is TypeScript-native, framework-agnostic (first-class Next app-router handler + a `nextCookies()`/server-session helper), ships email+password with a pluggable mailer, email-verification, session management, CSRF/origin checks, and a Prisma adapter that maps onto exactly these tables. It needs no second service or runtime. The only credible alternatives and why they lose here: **Auth.js/NextAuth** (session-token model is JWT-first and its Prisma schema differs from what's already migrated — adopting it would waste the existing tables); **Lucia** (now deprecated/al "learning resource", not a maintained library); **hand-rolled** (re-implements CSRF, verification-token expiry, session rotation — exactly the high-stakes code we don't want to own). No deviation from Better-Auth is justified.

**Where Better-Auth runs — the Next app, not Fastify.** This is the load-bearing choice and it is driven by the cookie-origin rule (CONTRACT §5, D29; `config.ts:118-141`):

- The session cookie must live on **APP_ORIGIN** (the Next items UI, apex) and must be **host-only** (no `Domain=` attribute) so it is *never* sent to `s3.{host}` (ias3), the replay origin, or the download origin. Archived JS and the untrusted compat surfaces must never see it (CONTRACT §5 "app session cookies are host-only and never sent to REPLAY/DOWNLOAD").
- Mounting Better-Auth in the Next server (`apps/web/app/api/auth/[...all]/route.ts`) means the cookie is set and read entirely within APP_ORIGIN. SSR pages read the session with Better-Auth's server helper; the upload proxy (below) reads it same-origin.
- The Fastify ITEMS API stays a **pure compat surface** authenticated only by the ias3 `LOW` keypair. No session/cookie logic leaks into the engine — this respects CONTRACT §0 (the engines "validate … not by reading `auth.*` directly"): the Next app *is* the AUTH/ITEMS TS side and legitimately owns `auth.*` via Prisma; Fastify never touches `auth.*` except through the keypair verifier it's handed.

Better-Auth's secret = the existing `IA_AUTH_SECRET` (`config.ts:67`), `baseURL = IA_BASE_URL`, `trustedOrigins = [IA_BASE_URL]`.

**How a web session authorizes an ias3 call — the bridge.** Two candidate designs; I pick **B**.

- **(A) Hand the browser a per-user LOW keypair and let it PUT to ias3 directly.** Rejected: ias3 is on `s3.{host}` (different origin from the app) so this needs CORS + the browser holding a long-lived S3 secret in JS/localStorage — a persistent XSS-exfiltration target, and the secret would ride cross-site. Violates the spirit of the host-only-cookie isolation.
- **(B, chosen) Session-cookie-authenticated upload endpoint on the app origin that proxies to ias3 server-side.** The browser POSTs `multipart/form-data` (files + metadata) to `POST /api/upload` **on APP_ORIGIN** (same-origin ⇒ the session cookie flows, no CORS, CSRF guarded by origin check + sameSite). The Next route handler: (1) authenticates the session; (2) checks registration/upload policy + quota + rate limit; (3) recovers the user's keypair secret by AES-GCM-decrypting `api_keypair.secretEnc` with a KEK derived from `IA_AUTH_SECRET`; (4) performs the ias3 `PUT` to the Fastify API **server-to-server** (exactly like `app/lib/api.ts` already server-fetches engines) with `Authorization: LOW {access}:{secret}` and `x-archive-meta-*` headers; (5) streams the result back. The secret never reaches the browser. Because the PUT carries the user's own keypair, Fastify attributes `createdById` from the verified keypair's `userId` (§3) — so **even a raw `ia`-CLI upload with that keypair is attributed to the same user**, with zero special-casing.

  Streaming note: the proxy should stream the request body through to Fastify (Node `Readable`) rather than buffer whole files, to respect `maxUploadBytes` and avoid memory blowups; enforce the byte ceiling as a counting transform that aborts past the limit.

This keeps one upload code path (the real ias3 surface, same one `ia` clients hit — so it stays tested), keeps secrets server-side, and keeps the compat engine session-agnostic.

**Diagram (textual):**
```
browser ──(session cookie, same-origin multipart)──▶ Next /api/upload (APP_ORIGIN)
                                                      │  auth session → user
                                                      │  policy + quota + ratelimit
                                                      │  decrypt secretEnc → LOW secret
                                                      ▼
                              Fastify ias3 PUT  (server-to-server, LOW access:secret)
                                                      │ verify LOW → {userId,...}
                                                      ▼  ensureItem(createdById=userId)
                                               blob store + items.item/file_revision
```

---

## 3. Data model

**No new tables are required** — the Better-Auth models and tenancy/quota/keypair tables already exist and are migrated (§0). The data-model work is a small set of **additive, non-breaking** changes:

### 3.1 `auth.api_keypair` — no column change, new semantics
Already has `userId, accessKey(unique), secretHash, secretEnc, label, scopes[], createdAt, lastUsedAt, revokedAt` (`schema.prisma:138-155`). Decisions to pin:
- `secretHash` ← **Argon2id** (replace the SHA-256 placeholder, `auth.ts:59`). Keep it behind the existing `hash` seam.
- `secretEnc` ← **AES-256-GCM** ciphertext of the raw secret, key = `HKDF-SHA256(IA_AUTH_SECRET, info="ias3-keypair-enc")`. Store `iv:tag:ciphertext` (base64). This is what the upload proxy decrypts (§2B). CONTRACT §7 already blesses keeping `secretEnc` recoverable; here it serves the server-side proxy (a legitimate recovery path), not just the deferred SigV2/V4 target.
- `scopes[]`: v1 uses `["upload"]` for a normal user key; the `web-*` service key (CONTRACT §11.2) and admin keys can carry narrower/broader scopes later.

### 3.2 `items.item.createdById` — already a column, start **populating** it
`item.createdById` + the `ItemCreatedBy` relation already exist (`schema.prisma:233,237`) with FK `ON DELETE SET NULL` (`migration.sql:355`). Today `ensureItem` never sets it (`prisma.ts:288-297`). Change: `EnsureItemInput` gains `createdById?: string` (`repo/types.ts:45-52`), set from the verified keypair's `userId` on *create only* (never overwrite on merge). `StoredItem` gains `createdById?: string` (`repo/types.ts:34-43`) and both repos surface it (`prisma.ts:432-442` load; `memory.ts`). **No migration needed** (column exists).

### 3.3 Verifier result carries the principal
`VerifyResult.keypair` (`auth.ts:33-37,39-41`) gains `userId: string` and `role: Role`. This is the single change that unlocks owner-scoped authz (§criteria 4/5). Purely a TS-shape change on the in-memory + new Prisma verifier.

### 3.4 Role field — one schema flag to resolve
`auth.user.role` is a Postgres enum `Role{admin,moderator,uploader,viewer}` (`schema.prisma:26-33,41`). Better-Auth's optional **admin plugin** expects `role` as a *string* column and (for ban/impersonation) extra fields (`banned/banReason/banExpires`, `session.impersonatedBy`). **Decision for v1:** do **not** adopt Better-Auth's admin plugin; keep the native enum and manage roles ourselves (a new signup defaults `viewer`; public mode promotes to `uploader` on verification; admin/moderator set by operator). This avoids a migration and keeps roles as the typed enum the ITEMS side already uses. If the admin plugin is wanted later, that's an additive migration (string role + ban columns) — note as a fork (§7).

### 3.5 Quota — already modelled, start writing it
`items.quota {userId unique, storageBytes, monthlyUsage, updatedAt}` exists (`schema.prisma:371-382`). v1: increment `storageBytes` transactionally when a file revision is sealed for an owned item; check against `config.quotas.maxStorageBytesPerUser` in the upload proxy *and* defensively in the ias3 write path. (Enforcement point detail in §5.)

**Migration approach:** the only schema-level edits are in TS types, not Prisma — so the single already-applied `init` migration stands. If §3.4 is later revisited, or if we add Better-Auth's `jwks` table (only if the WEB engine needs JWT validation, see §7), that's a new additive `prisma migrate dev` migration. Flag: **nothing in this plan drops or alters an existing column**, so it's safe for the frozen data state.

---

## 4. Build slices (dependency-ordered, each independently landable + testable)

Each slice lists **files**, the **proof**, and the **risk**. Slices a–d deliver the core acceptance; e–g complete the public posture.

### Slice a — DB-backed keypair verifier + principal (foundation)
- **Do:** add `PrismaKeypairVerifier implements KeypairVerifier` (new `apps/api/src/ias3/prismaVerifier.ts`) reading `auth.api_keypair` via `@ia-foss/db`, Argon2id-comparing `secretHash`, returning `{userId, role, scopes, label}`; touch `lastUsedAt`; reject `revokedAt`. Extend `VerifyResult`/`VerifiedKeypair` (`auth.ts:33-41`) with `userId/role`. Wire it in `server.ts:38` when `DATABASE_URL` present (mirror `defaultRepo()` `server.ts:88-97`). Add `argon2` dep to `apps/api`.
- **Files:** `apps/api/src/ias3/auth.ts`, `apps/api/src/ias3/prismaVerifier.ts` (new), `apps/api/src/server.ts`, `apps/api/src/deps.ts` (unchanged interface), `apps/api/package.json`.
- **Proof (in-container):** new vitest seeds a user+keypair in `ia_items_test`, asserts `verify()` returns the right `userId` for the good secret and the right reason for bad/revoked/unknown; existing `ias3.test.ts`/`metadata.test.ts`/`db.test.ts` stay green (they inject `InMemoryKeypairVerifier`, now with `userId` on added keys).
- **Risk:** Argon2id native build inside the container (argon2 has a native addon) — confirm it compiles under Node 22 in `ia-foss`; fallback `@node-rs/argon2` (prebuilt) or `scrypt` from `node:crypto` (no dep) if the native build is unavailable.

### Slice b — Better-Auth wiring + signup/login/logout + email verification
- **Do:** add `better-auth` to `apps/web`; create the server instance (`apps/web/app/lib/auth.ts`) with the Prisma adapter over `@ia-foss/db`, `emailAndPassword` enabled, `emailVerification` required in public mode, mailer → SMTP Mailpit in dev (host `127.0.0.1:1025`), secret=`IA_AUTH_SECRET`, `baseURL=IA_BASE_URL`, host-only cookie, `trustedOrigins=[IA_BASE_URL]`. Mount the catch-all handler `apps/web/app/api/auth/[...all]/route.ts`. Gate `/sign-up` on `config.features.openRegistration` (read via a tiny server config shim in `apps/web`). Replace the inert login/signup client stubs with real calls to the Better-Auth client; add a session-aware header (server-read session → pass `user` prop into `SiteHeader`, `components/SiteHeader.tsx:111-125`) and a `/account` page.
- **Files:** `apps/web/package.json`, `apps/web/app/lib/auth.ts` (new), `apps/web/app/lib/auth-client.ts` (new), `apps/web/app/api/auth/[...all]/route.ts` (new), `apps/web/app/login/page.tsx`, `apps/web/app/signup/page.tsx`, `apps/web/app/account/page.tsx` (new), `apps/web/app/layout.tsx` + `components/SiteHeader.tsx` (session prop), optional `apps/web/middleware.ts` (protect `/upload`,`/account`).
- **Proof:** (mostly browser/manual) sign up a user with `IA_MODE=public` → verification mail visible at Mailpit `:8025` → verify → logged-in header shows the user; `IA_MODE=self-host` → signup returns 403. Automated: a vitest/route test asserting `openRegistration=false` ⇒ signup route refused; a unit test of the config→policy shim.
- **Risk:** Better-Auth Prisma-adapter field-name mismatch against the hand-written schema (e.g. it may expect a `Verification.updatedAt` or specific casing). Mitigate by running Better-Auth's schema-check/CLI in *diff* mode against the existing models first, before writing any migration; the models look exact (§0) but verify.

### Slice c — session → keypair issuance + ias3 authz bridge
- **Do:** on first verified login (Better-Auth `after`/`databaseHooks`), issue the user's ias3 keypair: random `accessKey` (e.g. `IAFOSS` + base32), random secret, store `secretHash`(Argon2id)+`secretEnc`(AES-GCM), `scopes:["upload"]`. Add a server util `issueKeypair(userId)` + `recoverSecret(keypair)` (shared `apps/web/app/lib/keypair.ts`, KEK from `IA_AUTH_SECRET`). Show the keypair on `/account` (secret revealed once). In Fastify, make `ensureItem` set `createdById` from the verified keypair (`ias3.ts:65,82`; `requireVerifiedAuth` now returns `userId`).
- **Files:** `apps/web/app/lib/keypair.ts` (new), `apps/web/app/account/page.tsx`, Better-Auth hook in `apps/web/app/lib/auth.ts`, `apps/api/src/routes/ias3.ts` (pass `createdById`), `apps/api/src/repo/types.ts` + `repo/prisma.ts` + `repo/memory.ts` (`createdById` on create).
- **Proof:** DB test — after issuance exactly one active keypair per user; `secretEnc` decrypts to a secret whose Argon2id hash equals `secretHash`; an ias3 `PUT` authenticated with that keypair creates an item whose `createdById` = the user. Round-trip: recover secret → build LOW header → `verify()` ok.
- **Risk:** KEK management — if `IA_AUTH_SECRET` rotates, all `secretEnc` become undecryptable. Document a re-issue path; store a key-version byte in the ciphertext envelope to allow future rotation.

### Slice d — browser upload form → `POST /api/upload` proxy → ias3
- **Do:** build the archive.org-style preset-metadata upload form (title/identifier/description/subject/creator/date/collection/mediatype/language/license/test-item/more-options) **+ URL-query presets** (the queued "Upload UI upgrade" / 2013 beta-uploader deep-link) in `apps/web/app/upload/page.tsx`. Add the same-origin route handler `apps/web/app/api/upload/route.ts`: auth session → policy (openRegistration not required, but `anonymousUploads=false` ⇒ require session; `config.ts:80,91`) → quota/rate-limit → recover keypair → stream ias3 `PUT`(s) (make-bucket then per-file) to Fastify with `x-archive-meta-*` headers → return `/details/{id}`.
- **Files:** `apps/web/app/upload/page.tsx`, `apps/web/app/api/upload/route.ts` (new), `apps/web/app/lib/api.ts` (add a server-side ias3-PUT helper alongside the existing GET helpers).
- **Proof:** browser — sign in, upload a PDF with title+mediatype, land on `/details/{id}` showing the file; `/search` finds it; network tab shows the multipart hitting only APP_ORIGIN and no secret in any browser request. Automated: a route-handler test posting a small multipart with a mocked session asserts a LOW-authed server-side PUT is made and ownership recorded.
- **Risk:** streaming + size-limit correctness (don't buffer; abort past `maxUploadBytes`); identifier collision + reserved-identifier rejection is already enforced server-side (`ias3.ts:19-31,206-214`) so the form must surface those IA-XML errors legibly.

### Slice e — scoped visibility in search / download / metadata / ias3 GET
- **Do:** thread a **caller principal** `{userId?, role?}` into the repo. For the **compat surfaces** the principal comes from the verified keypair (already available after slice a). Extend `SearchQuery` (`repo/types.ts:85-100`) and `getItem` with an optional `caller`; change the repo visibility predicate from hard `public+active` (`prisma.ts:123,200-201,256-257`; `memory.ts:44`) to: *public* always; *unlisted* excluded from search but served on direct GET; *private* only if `caller.userId==createdById` or `role∈{admin,moderator}`; darked ⇒ 451 for all but mod/admin. Fix the ias3 GET private check (`ias3.ts:121-123`) and download (`download.ts:42`) and metadata (`metadata.ts:47-53`) to use owner-scoping, not mere key-presence.
- **Files:** `apps/api/src/repo/types.ts`, `repo/prisma.ts`, `repo/memory.ts`, `routes/search.ts`, `routes/ias3.ts`, `routes/download.ts`, `routes/metadata.ts`.
- **Proof:** DB tests — owner keypair sees own private item in search+metadata+download+ias3 GET; a *second* user's keypair gets 0 results / 403 / 404; anon unchanged; unlisted absent from search but 200 on direct download. Existing anon tests stay green.
- **Risk:** this is the **correctness-critical** slice (authz leaks). Apply the authz filter in SQL **before** `rows`/count (CONTRACT §6/§4, D16′ — the repo already does this for the public predicate, extend the same WHERE). The "any valid keypair reads any private item" bug (`ias3.ts:121`) ships today, so this slice is a security fix, not just a feature.

### Slice f — quotas + rate limits + registration policy (`IA_MODE`)
- **Do:** enforce `maxStorageBytesPerUser`/`maxUploadBytes` in the upload proxy (pre-check) and transactionally update `items.quota.storageBytes` on seal (defensive re-check in the ias3 write path). Add rate limits on auth endpoints (sign-up/sign-in/verify) and the upload proxy (`@fastify/rate-limit` for Fastify compat routes; an in-process limiter or Better-Auth's built-in rate-limit for the Next auth/upload routes; Redis-backed since `REDIS_URL` exists, `config.ts:65`). Gate every policy on `config.features.*` so `self-host` stays frictionless.
- **Files:** `apps/web/app/api/upload/route.ts`, `apps/api/src/routes/ias3.ts` (defensive quota), a new `apps/api/src/quota.ts`, `apps/web/app/lib/auth.ts` (auth rate-limit), `packages/core/src/config.ts` (no change — flags exist).
- **Proof:** set a tiny `IA_QUOTA_STORAGE_BYTES`; upload over it → rejected before commit, `quota.storageBytes` unchanged; under self-host (0) → allowed. Hammer sign-in → 429 after N. Unit test the quota accounting (seal increments; delete decrements — mirror `recomputeItemSize` `prisma.ts:477-489`).
- **Risk:** quota accounting races (concurrent uploads) — reuse the `SELECT … FOR UPDATE` row-lock pattern already proven for `item_size` (`prisma.ts:472-474`); lock the `quota` row per user.

### Slice g — roles + moderation / takedown-451
- **Do:** admin/moderator UI + endpoints to darken an item (`item.state=darked`) and record `items.takedown` + `items.audit_log`; compat surfaces return **451** for darked items (CONTRACT §6.4/D27; `metadata.ts:374` already emits `is_dark`). Role checks via the principal (slice e). Public mode exposes a report form feeding `items.takedown` (`reporterEmail` field exists, `schema.prisma:358`).
- **Files:** `apps/api/src/routes/*` (451 on darked), a new `apps/api/src/routes/moderation.ts` (session- or admin-keypair-authed), `apps/web/app/account`/admin pages, `repo` takedown/darken methods.
- **Proof:** moderator darkens an item → anon GET/download/metadata/ias3 → 451 with audit row; non-mod cannot darken (403); owner still blocked from un-darkening.
- **Risk:** 451 vs 404 disclosure choice (451 admits existence) — match CONTRACT §6.4 (explicit 451 + audit) for takedowns, but keep *private* items as 404/empty (non-disclosing). Don't conflate darkened (451) with private (invisible).

---

## 5. Security analysis (the high-stakes part)

1. **Open-registration abuse (spam/bot signup).** Primary posture is open reg, so this is the top risk. Mitigations in-scope: email verification required before any keypair/upload (slice b/c); rate-limit sign-up per IP + per email domain (slice f, Redis-backed); `moderationQueue=true` default in public mode (`config.ts:81`) so new users' public items can be held for review; audit every signup. **CAPTCHA / proof-of-work is explicitly out of scope to *solve* here** — note it as a fork (§7): Better-Auth has a `captcha` plugin (hCaptcha/Turnstile/reCAPTCHA) that can be slotted in, but choosing a provider is a user decision and some are non-FOSS/third-party-data-sharing (relevant to an AGPL self-host). Also: disposable-email blocking and a per-user keypair/item cap are cheap additional levers.
2. **Session fixation / CSRF.** Better-Auth rotates the session on login (no fixation) and validates `Origin`/`trustedOrigins` on state-changing requests; cookie is `HttpOnly; SameSite=Lax; Secure` (Secure mandatory — CONTRACT §5 "HTTPS-only"). The upload proxy is same-origin POST, so SameSite=Lax already blocks cross-site form posts; add an explicit `Origin` allow-list check in `/api/upload` as defense-in-depth. No state-changing GETs.
3. **Cookie isolation vs replay/download origins.** The single most important deployment invariant: the session cookie is **host-only** (no `Domain`) on APP_ORIGIN, so it is not sent to `s3.{host}`, the replay origin, or the download origin (CONTRACT §5; enforced-adjacent by `validateConfig` 3-origin check, `config.ts:118-141`). Because Better-Auth runs *in the Next app* (§2), the cookie physically cannot be issued on the compat/replay/download origins. Verify in a browser that the `Set-Cookie` has no `Domain=` and that ias3/replay requests carry no cookie.
4. **SSRF on server-side fetch.** The app already does server-side fetches to engines (`app/lib/api.ts:1-5`) and the upload proxy adds one. These target **fixed, config-supplied** base URLs (`IA_API_BASE_URL`), never user-supplied hosts — keep it that way (never let a form field choose the upstream). The genuinely dangerous SSRF vector is **`anonymousCrawls` / Save-Page-Now / backfill**, which `validateConfig` already warns on (`config.ts:150-156`) and which is out of this phase — flag that the capture subsystem must validate/allow-list crawl targets (CONTRACT/D25). The metadata-write JSON-Patch path is server-evaluated and does not fetch (`metadata.ts:184-300`), so no SSRF there.
5. **Keypair secret storage.** `secretHash` = Argon2id (slow KDF, replacing the SHA-256 placeholder `auth.ts:59`), `secretEnc` = AES-256-GCM under a KEK derived from `IA_AUTH_SECRET` (§3.1). Raw secret shown once, never logged, never sent to the browser (§2B). The proxy decrypts in-memory per request. Compromise of the DB alone does not yield usable secrets without `IA_AUTH_SECRET`. Constant-time compare already present (`auth.ts:98-107`). **Residual risk:** `IA_AUTH_SECRET` now protects *both* sessions and keypair encryption — its leak is catastrophic; document it as the one secret to guard, with a rotation/re-issue path (slice c risk).
6. **Rate-limit / quota enforcement points.** Quota checked in the upload proxy (pre-commit) **and** re-checked in the ias3 write path (`ias3.ts:99-107`) so a direct `ia`-CLI upload with the user's keypair can't bypass the browser-side check. Accounting under a per-user `quota` row lock (reusing the proven `FOR UPDATE` pattern, `prisma.ts:472-474`). Auth endpoints rate-limited to blunt credential-stuffing/enumeration.
7. **Authz leak (existing bug).** Today any valid keypair reads any private item (`ias3.ts:121`, `download.ts:42`, `metadata.ts:47`). Slice e closes it with owner-scoped principal checks applied in-SQL before paging/counting (CONTRACT §6/§4, D16′). Treat slice e as a security fix, test both positive (owner sees) and negative (other user denied) paths.
8. **Disclosure semantics.** Private ⇒ non-disclosing (404/empty, as metadata already does for absent items `metadata.ts:48-52`); darkened ⇒ 451 + audit (admits existence, per CONTRACT §6.4/D27). Don't leak a private item's existence via timing or distinct error codes.
9. **Email-verification token hygiene.** Better-Auth handles single-use, expiring tokens in `auth.verification`; ensure the verification + password-reset links are HTTPS and short-TTL, and that the mailer is SMTP-only in dev (Mailpit) — never a third-party mail provider by default (AGPL self-host privacy; provider choice is a fork §7).

---

## 6. Verification contract (exact commands + what needs a browser)

All commands run **inside** the project's dev container, never on the host. DB tests need
`ITEMS_TEST_DATABASE_URL`/`ia_items_test`.

- **Baseline stays green (every slice):**
  `pnpm --filter @ia-foss/api test && pnpm --filter @ia-foss/api typecheck`
  `pnpm --filter @ia-foss/web test && pnpm --filter @ia-foss/web typecheck && pnpm --filter @ia-foss/web build`
  `pnpm --filter @ia-foss/core test` · `pnpm --filter @ia-foss/db db:validate`
- **Slice a:** `pnpm --filter @ia-foss/api test -t 'keypair verifier'` (new) → owner/bad/revoked/unknown cases; expect existing `ias3.test.ts`, `metadata.test.ts`, `db.test.ts` unchanged.
- **Slice b:** `pnpm --filter @ia-foss/web test -t 'registration policy'` (openRegistration gating). Then **manual/browser**: `docker compose up postgres mailpit`, run the app, sign up → see mail at `http://127.0.0.1:8025` → verify → session present. `IA_MODE=self-host` ⇒ signup 403.
- **Slice c:** `pnpm --filter @ia-foss/api test -t 'ownership'` — ias3 PUT with an issued keypair sets `item.createdById`. DB assertion that `secretEnc`→decrypt→Argon2id==`secretHash`.
- **Slice d:** `pnpm --filter @ia-foss/web test -t 'upload proxy'` (route handler, mocked session, asserts server-side LOW PUT + no secret echoed). **Browser:** sign in, upload a file, confirm `/details/{id}` + `/search`, and in DevTools that no browser request carries `LOW`/secret and all go to APP_ORIGIN.
- **Slice e (security):** `pnpm --filter @ia-foss/api test -t 'visibility scope'` — matrix of {anon, owner, other-user, admin} × {private, unlisted, public} × {search, metadata, download, ias3 GET}. This is the gate; expect explicit negative-path assertions.
- **Slice f:** `pnpm --filter @ia-foss/api test -t 'quota'` (seal increments / over-limit rejected / delete decrements, under row lock) + an auth rate-limit test (N+1 → 429).
- **Slice g:** `pnpm --filter @ia-foss/api test -t 'takedown 451'` — darken ⇒ 451 + `items.takedown`/`audit_log` rows; non-mod darken ⇒ 403.
- **Manual-only / needs a human:** the full email round-trip, cookie `Domain`/`Secure`/`SameSite` inspection across the three origins, and the browser network-tab "no secret leaves the server" check. I did **not** run any of these — they are specified, not verified.

---

## 7. Open questions / forks for the coordinator + user (expensive-to-reverse)

1. **Email provider.** Dev = Mailpit (already in compose). Production SMTP is undecided. Fork: bundle a self-hostable SMTP relay vs document "bring your own SMTP" vs a third-party API (SendGrid/Resend/Postmark — non-FOSS, data leaves the box; conflicts with AGPL self-host ethos). Recommend "bring your own SMTP" as the v1 default. Reversible, but it shapes the signup UX (verify-required vs optional).
2. **Anti-abuse / CAPTCHA.** Out of scope to *solve*, but a provider choice gates open-registration safety. Better-Auth's `captcha` plugin supports Turnstile/hCaptcha/reCAPTCHA — Cloudflare Turnstile is the most self-host-friendly, but all are third-party. Fork: Turnstile vs a FOSS proof-of-work (e.g. Altcha) vs invite-only public mode. Expensive to retrofit UX later.
3. **Are per-user keypairs exposed to users, or server-side only?** My design exposes them on `/account` so users can drive the `ia` CLI (matches archive.org's "your S3 keys" page) — but that widens the attack surface (users mishandling secrets) and means `secretEnc` recovery is load-bearing. Alternative: keep keypairs **server-side only**, browser-upload-only, and never show the secret (then `secretEnc` is only for the deferred SigV2/V4 target). This is a product + security fork the user should decide; it changes slice c's UI and the §5.5 threat model. **Recommend exposing them** (compat parity is a core project goal, D4), with a one-time reveal + easy rotation.
4. **Does the WEB (Python) engine need to validate user sessions?** CONTRACT §0/§11.3 envisions JWT/introspection between engines. For Phase 6 (ITEMS/app only) it does not — but if private *replay* is later driven by the web session, Better-Auth's `jwt`+`jwks` plugins (new `auth.jwks` table = an additive migration) would let the Python engine validate tokens offline. Decide now whether to enable the JWT/JWKS plugin at signup time so the table exists early, or defer. Low cost to add later; flagging so it's a conscious choice.
5. **Role on verification.** Should a verified public signup auto-promote `viewer→uploader`, or stay `viewer` until an operator/first-upload grants it? Affects whether open registration alone enables uploading. Recommend auto-`uploader` in public mode, `viewer` in self-host (operator promotes).
6. **Better-Auth admin plugin vs native enum (§3.4).** Adopting it later is an additive migration (string `role` + ban columns). Confirm we're fine managing roles natively for v1.

---

## 8. One-paragraph summary (for the coordinator)

Phase 6 is **wiring, not green-field**: the Better-Auth-shaped `auth.*` tables, `quota`, `api_keypair`, the `Role` enum, the `IA_MODE`/features/quota config, and the pluggable `KeypairVerifier` seam already exist and are migrated — so no new tables are needed, only additive TS-type changes and population of `item.createdById`. Install **Better-Auth in the Next.js app-router** (not Fastify) so the session cookie lives host-only on APP_ORIGIN and never reaches the ias3/replay/download origins (CONTRACT §5); authorize browser uploads through a **same-origin Next `/api/upload` proxy** that authenticates the session, enforces policy/quota/rate-limit, recovers the user's AES-GCM-encrypted ias3 secret server-side, and performs the real `LOW`-authed ias3 PUT to Fastify — so the browser never holds a secret and raw `ia`-CLI uploads with the same keypair are attributed identically. Ship it in seven ordered slices (verifier+principal → Better-Auth/signup → keypair issuance+ownership → upload proxy/form → owner-scoped visibility → quota/rate-limit/policy → roles/takedown-451), with slice e doubling as a fix for a live authz leak.


---

# Addendum — review dispositions (binding)


A review of this plan (REVISE) raised 5 findings; all 5 were accepted.
These resolutions are binding on the build slices and supersede the plan where they conflict.

## SESSION-01 (high) — mutation authorization (owner/admin) on EVERY write
The plan only scoped reads. Enforce, BEFORE any `ensureItem` merge or blob write:
- **Auto-create PUT** (new identifier): set `item.createdById = principal.userId` atomically with creation.
- **Existing-bucket PUT / DELETE / metadata POST**: require `principal.userId === item.createdById` OR `principal.role ∈ {admin, moderator}`. Otherwise `AccessDenied` (ias3 S3-XML) / bare 403 (metadata).
- Concurrent create: the identifier is unique; on a create race the loser must re-resolve ownership (don't silently merge into another user's item).
- Tests: user B cannot PUT/DELETE/modify user A's item (public AND private); admin can; owner can.
- This is the HIGHEST-priority item → folded into the first build slice (security foundation), not deferred to slice e.

## SESSION-02 (high) — real private read + download path
- **Server-side reads carry identity:** the Next server attaches the user's Better-Auth **session JWT** (enable Better-Auth's JWT/JWKS plugin) to its API fetches (`fetchItem`/`fetchSearch`/metadata). The API validates the JWT → principal → owner/role-scoped results. `search()` gains an optional caller principal; the hard `public+active` predicate becomes `public+active OR (owned-by/role-visible)`.
- **Private downloads:** for non-public files, `downloadUrl` becomes a **signed, expiring URL** (HMAC over identifier/filename/exp/userId with a download-scoped key derived from `IA_AUTH_SECRET`), validated on the download origin; darkened/taken-down items reject (451). Public files keep plain URLs. Never expose LOW secrets to the browser; never serve active raw files on the app origin.
- Acceptance: a signed-in owner sees their private item in details/search and can download it; an anonymous or non-owner user cannot.

## SESSION-03 (high) — persist item visibility
- Add `visibility` to `EnsureItemInput` and an authenticated create/update that writes the `item.visibility` COLUMN (validate enum `public|unlisted|private`), NEVER stored as ordinary metadata.
- ias3 create transports visibility via a dedicated header (e.g. `x-archive-meta-visibility` mapped to the column, or an `x-archive-visibility` header) and the `/api/upload` proxy forwards the form's choice.
- Private creation is ATOMIC with ownership: a new private item is created private+owned in one tx, before it is ever publicly readable. Existing-item visibility change requires owner/admin.
- Tests: create private via proxy + via compat route → column is `private`, not a metadata row; never transiently public.

## SESSION-04 (high) — quota reserved at staging, before permanent publish
- Enforce per-user byte limits WHILE STAGING the upload, and RESERVE quota atomically (a tx on the user's `Quota` row, the R4 row-lock pattern) BEFORE the content-addressed blob is sealed/published; RELEASE the reservation on failure.
- Unknown-length uploads: enforce a hard max and abort the stream when exceeded.
- Rejected uploads must leave NO permanent unreferenced blob; shared blobs are respected; §8.5 orphan reconciliation remains the backstop, not the primary mechanism.
- Tests: concurrent uploads, unknown-length, and "rejected leaves no orphan".

## SESSION-05 (medium) — idempotent keypair issuance
- Issue the user's active keypair inside a transaction that locks the user row (`SELECT … FOR UPDATE`) and checks-then-inserts, so concurrent logins converge on ONE active key. Prefer ALSO a DB guarantee: a partial/unique index ensuring one ACTIVE `ApiKeypair` per user (schema change — coordinator approves this one; describe it for review before applying).
- The `/api/upload` proxy selects that single active key deterministically.
- Tests: two simultaneous first-logins issue exactly one active keypair.

## Forks resolved with configurable defaults (not expensive-to-reverse)
- **Email:** bring-your-own-SMTP (operator sets SMTP env; Mailpit in dev). No third-party mail API.
- **Anti-abuse:** baseline = required email-verification-before-upload + Redis rate-limits + moderation queue (public default). CAPTCHA is an OPTIONAL, pluggable, off-by-default add-on (prefer self-hostable Altcha/PoW over third-party); do not hard-depend on any third party.
- **Per-user keypairs:** EXPOSED to the user (shown once, regenerable) for `ia`-CLI / `internetarchive` compat parity — matches the project's drop-in-compat goal. Secret stored Argon2id-hashed (verify) + AES-GCM-encrypted (proxy use), never re-shown.
- **Better-Auth JWT/JWKS:** ENABLE now (needed by SESSION-02 server-side reads; also lets the Python WEB engine validate sessions later).
- **Verified public signup role:** auto-promote `viewer → uploader` on email verification (public mode).
