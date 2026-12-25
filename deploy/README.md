# Deploying IA-FOSS

Two compose files live under `deploy/compose/`:

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | **Dev** data plane only (postgres/redis/garage/pywb/mailpit). Apps run from your workspace. |
| `docker-compose.prod.yml` | **Production**: builds and runs the three app images behind a 3-origin Caddy reverse proxy. |

This document covers the production file.

Once it is running, [AFTER-INSTALL.md](AFTER-INSTALL.md) is the short guide to the first hour:
your account, the archive's name, adding content, and what to check before relying on it.

## What comes up

```
                         ┌───────────────────────── Caddy (:80/:443) ─────────────────────────┐
  browser ── HTTPS ───►  │  APP origin        REPLAY origin          DOWNLOAD origin           │
                         │  IA_BASE_URL        IA_REPLAY_BASE_URL     IA_DOWNLOAD_BASE_URL      │
                         └──────┬───────────────────┬───────────────────────┬─────────────────┘
                                │                   │                       │
                            web:3000            pywb:8080               api:8080
                           (Next.js UI)     (rewritten replay)     (raw bytes + thumbnails)
                                │                                       │
          server-side ─────────┼───────────────┐                       │
          (never the browser)  ▼               ▼                        ▼
                         web-engine:8081     api:8080            postgres · redis · garage
                         (CDX index API)   (metadata/ias3)        (internal, not published)
```

Three app images are built from this repo:

- `ia-foss/api` — ITEMS engine (TypeScript/Fastify). Serves the internal metadata/ias3/search
  API **and** the browser-facing DOWNLOAD origin (`/download/*` forces `Content-Disposition:
  attachment` + `nosniff`; `/services/img/*` redirects to the download bytes).
- `ia-foss/web` — Next.js 14 UI (standalone server build). Server-renders; calls the engines
  over the internal network.
- `ia-foss/web-engine` — WEB engine (Python/FastAPI). Owns the Postgres `web` schema, serves the
  CDX projection. Internal only.

pywb (replay), postgres, redis and garage are pulled as upstream images.

## The three origins (CONTRACT §5)

Replay security requires **three distinct registrable domains** (eTLD+1) — not three subdomains
of one domain, and not three ports of one host. A frame is not isolation: archived JavaScript and
cookies on the replay/download origins must be unable to reach the trusted app origin.

| Env var | Role | Upstream | Example |
| --- | --- | --- | --- |
| `IA_BASE_URL` | APP (trusted UI) | `web:3000` | `https://archive.example.org` |
| `IA_REPLAY_BASE_URL` | REPLAY (isolated content) | `pywb:8080` | `https://replay-example.net` |
| `IA_DOWNLOAD_BASE_URL` | DOWNLOAD (raw bytes) | `api:8080` | `https://files-example.io` |

Point DNS for all three names at the host. Caddy auto-provisions Let's Encrypt certificates for
them (set `CADDY_ACME_EMAIL`). The same three values are what the app uses to build links and what
`@ia-foss/core` checks at boot — in `IA_MODE=public` the ITEMS API **refuses to start** unless the
three are distinct sites.

### The archive.org layout (one domain, subdomains) — opt-in

archive.org itself serves the Wayback Machine from `web.archive.org`. To run one domain the same
way, set `IA_ORIGIN_ISOLATION=subdomain` and use three different hostnames of it:

| Env var | Example |
| --- | --- |
| `IA_BASE_URL` | `https://archive.example` |
| `IA_REPLAY_BASE_URL` | `https://web.archive.example` |
| `IA_DOWNLOAD_BASE_URL` | `https://dl.archive.example` |

This is a weaker boundary than three separate domains — archived pages share a *site* with your
logins — so it is never the default. That one variable switches everything that holds it up:

- the apps accept sibling subdomains (still refusing two roles on one hostname, and plain http);
- login cookies are issued with the `__Host-` prefix, which a subdomain cannot overwrite;
- Caddy sends an extra `sandbox` policy on every archived page (no cookie or storage access, even
  when the page is opened directly) and drops any `Set-Cookie` an archived response carries.

Caddy refuses to start on any other value. Switching an existing install signs everyone out once,
because the cookie name changes. If you terminate TLS with something other than the shipped
Caddyfile, you must reproduce those two edge rules yourself.

Edge hardening applied by `Caddyfile` (the pywb defaults are unsafe cross-site): a host-pinned CSP
on **every** replay/download response, `frame-ancestors` on the replay origin pinned to the app
origin, pywb's reflected CORS (`Access-Control-Allow-Origin` + credentials) stripped, and
`X-Content-Type-Options: nosniff` everywhere. Caddy does not touch the app's `Content-Disposition`.

## Configure and run

```sh
cd deploy/compose
cp .env.prod.example .env
# edit .env: set the three IA_*_BASE_URL domains, IA_AUTH_SECRET, POSTGRES_PASSWORD,
# the S3 key/secret, and CADDY_ACME_EMAIL.

docker compose -f docker-compose.prod.yml config      # validate: parses + resolves env
docker compose -f docker-compose.prod.yml up -d --build
```

Required `.env` keys (no safe defaults; compose errors out if unset): `IA_BASE_URL`,
`IA_REPLAY_BASE_URL`, `IA_DOWNLOAD_BASE_URL`, `IA_AUTH_SECRET`, `POSTGRES_PASSWORD`,
`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. See `.env.prod.example` for the full set.

### First boot: create the owner

A new instance has no accounts, and in `IA_MODE=self-host` sign-up is closed, so the first account
is made from the server:

```sh
cd deploy/compose
docker compose -f docker-compose.prod.yml --profile tools run --rm create-admin you@example.org
# prints a generated password once; log in at IA_BASE_URL and change it
```

Or in the browser: set `IA_SETUP_CODE` (16+ characters) in `.env`, `up -d`, open `/setup` and
enter the code with your email address and a password. The page works only while the archive has
no account at all; remove the code afterwards if you like.

The first account made either way is an **owner**; later ones made with the command are administrators unless you say
otherwise (`--role owner|admin|moderator|uploader`). The same tool changes an existing account's
role and replaces a lost password (`--reset-password`, which also signs that account out
everywhere). Set `IA_NEW_PASSWORD` (12+ characters) in the environment to choose the password
instead of having one generated. It is also the way back in if every owner is locked out.

### Who runs the archive

| Role | Can |
|---|---|
| Owner | Everything an administrator can, and the only one who can make or remove administrators and owners. Several owners may exist; the last one cannot be demoted or deleted (the database refuses). |
| Administrator | The Users screen (`/admin`: make members moderators, give the import permission), the activity record (`/admin/activity`), imports (`/import`), and everything a moderator can. Cannot change an administrator or an owner. |
| Moderator | `/moderation`: reports about items, requests to remove saved pages, web archive rules, the list of saved pages; may open someone's private files (recorded). |
| Member | An ordinary account. |

After the first login, everything above is done in the browser: the account menu shows
**Administration** and **Moderation** to those who have them. An account can also be given the
permission to import from archive.org without becoming staff (Users screen; it needs a verified
email address).

**Upgrading an install that predates owners:** the oldest administrator becomes the owner
automatically; the other administrators stay administrators. Check `/admin` after upgrading and
change it there if that is not the right person.

### Choices the operator makes (`.env`)

All optional; `.env.prod.example` documents each.

- `IA_ITEM_VISIBILITY` — which of `public`, `unlisted`, `private` uploads may have (any
  combination; the first listed is the default). Existing items keep theirs until changed.
- `IA_SAVE_ACCESS` — who may save web pages: `anyone` (default), `members`, `staff`; and
  `IA_SAVE_DAILY_LIMIT` / `IA_SAVE_DAILY_LIMIT_GUEST`.
- `IA_CAPTURE_EXPORT` — whether a capture can be downloaded as the original file.
- `IA_ITEM_XML` — `on` gives every item archive.org's two catalog files, `{id}_meta.xml` and
  `{id}_files.xml`, in its file listing and as downloads (off by default). They are written when
  downloaded, never stored; items with more than 20,000 files do not get them.
- `IA_IMPORT_COLLECTIONS` — `off` stops an import from archive.org also recording the collections
  the item belongs to (on by default: each missing one becomes an empty collection with
  archive.org's title and description, owned by the importing account, as visible as that import).
- `IA_AUDIO_PLAY` — which copy of a recording the audio player plays when an item holds several:
  `smaller` (default, as on archive.org: the MP3 when there is one) or `original` (the uploaded file).
- `IA_AUDIO_TRACK_NAMES` — what the audio player calls a track: `title` (default, as on
  archive.org: the title the file states, "Intro") or `file` (the file's name, tidied:
  "01 hoxton - intro", which keeps the track number and the artist).
- `IA_REMOVAL_REQUESTS` — whether anyone can ask, through a form, for saved pages to be removed
  (on by default in public mode). A request only queues for the moderators.
- `IA_ARCHIVE_ORG_SEND` — members can give the archive their own archive.org keys and have it
  send their public items there (on by default; `off` hides it). The keys are stored sealed with
  `IA_AUTH_SECRET`, so changing that secret means people enter their keys again.
- What is saved and shown from the web is decided on `/moderation` → *Web archive rules*: hide an
  address (one page, part of a site, a site, a domain), stop saving it while still showing what
  is there, or keep an allow list so only chosen sites are ever saved. Hiding never deletes: the
  saved bytes stay in storage.

### Outgoing mail (`SMTP_*`)

A public instance (`IA_MODE=public`, open sign-up) must be able to send mail: a new account
confirms its address by email before it can upload, and password resets are sent by email. Set
`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM` in `.env`. A private instance
whose accounts are all made with `create-admin` can leave `SMTP_HOST` empty.

### First-boot: Garage key + bucket

Garage starts empty. Create a layout, key and bucket, then put the key/secret in `.env`:

```sh
cd deploy/compose
G="docker compose -f docker-compose.prod.yml exec garage /garage"
$G status                                             # note the node id
$G layout assign -z dc1 -c 10G <node-id> && $G layout apply --version 1
$G key create ia-foss-key                             # copy the Access/Secret into .env
$G bucket create ia-foss
$G bucket allow --read --write ia-foss --key ia-foss-key
# put S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY in .env, then: up -d (recreates api/web)
```

For real durability edit `garage.toml`: 3+ nodes across failure domains, `replication_factor` ≥ 3,
and fresh `rpc_secret` / `admin_token` (`openssl rand -hex 32`).

### Where item files are stored (`IA_BLOB_BACKEND`)

Uploaded item files (the ITEMS engine's blobs) go to one of two places:

| `IA_BLOB_BACKEND` | Bytes live in | Notes |
|---|---|---|
| `local` (default) | the `blobs` Docker volume | Simple; you must back the volume up (`backup.sh`). |
| `s3` | the bucket set by `S3_*` | Any S3-compatible store (Garage, Mega S4, R2, AWS). The `blobs` volume is then only staging space for uploads in flight — it needs free room for the largest single upload, not for the archive. |

Having `S3_*` set does **not** switch the backend; only `IA_BLOB_BACKEND=s3` does. The api and
worker must use the same value. Keys are `blobs/<aa>/<bb>/<sha256>` in both, so switching an instance
that already has files is a copy, with no database change:

```sh
cd deploy/compose
C="docker compose -f docker-compose.prod.yml --profile tools"
$C run --rm migrate-blobs            # dry run: counts what would be copied
$C run --rm migrate-blobs --apply    # copy
# then set IA_BLOB_BACKEND=s3 in .env and: docker compose -f docker-compose.prod.yml up -d
```

The copy is re-runnable, skips what is already in the bucket, re-hashes every file and never deletes
locally. On the bucket, add a lifecycle rule that expires incomplete multipart uploads (a crashed
upload cannot clean up after itself). Optional: `S3_KEY_PREFIX` to share a bucket,
`IA_BLOB_STAGING_DIR` to stage uploads somewhere other than the blobs volume.

### Where saved web pages are stored (`IA_WARC_BACKEND`)

Web captures (the WARC files written by Save Page Now and by imports) follow the same choice:

| `IA_WARC_BACKEND` | Bytes live in | Notes |
|---|---|---|
| `local` (default) | the `warc` Docker volume | You must back the volume up (`backup.sh`). |
| `s3` | the same bucket, under `warc/` | The `warc` volume is then only where a capture is written before it is uploaded; it needs room for one import (`IA_BACKFILL_MAX_BYTES`), not for the archive. |

A capture is uploaded first and added to the index second, and a stored file is never overwritten.
Replay never reads the volume or the bucket itself: it asks the web-engine for the bytes over the
internal network, so only the web-engine holds the storage keys.

Switching an instance that already has captures is a copy, with no database change:

```sh
cd deploy/compose
C="docker compose -f docker-compose.prod.yml --profile tools"
$C run --rm migrate-warcs            # list what would be copied
$C run --rm migrate-warcs --apply    # copy; every file is checked against its recorded SHA-256
# exit status 0 = the bucket is a complete copy. Then set IA_WARC_BACKEND=s3 in .env and: up -d
```

The tool never deletes local files and never overwrites an object; it reports `MISSING`,
`DAMAGED` or `CONFLICT` for anything it could not copy faithfully. Keep the `warc` volume until
you have checked replay.

### Database migrations

The app images do not migrate on boot. Two one-shot compose services do it instead and run
automatically on every `up`, before the apps start:

- `migrate-items` — ITEMS (`auth`, `items` schemas): `prisma migrate deploy`.
- `migrate-web` — WEB (`web` schema): `alembic upgrade head`.

`api`, `worker` and `web-engine` wait for them to exit 0, so a failed migration keeps the apps down
rather than running against a half-built schema. Both are no-ops when the schema is current. To run
one by hand or read its output:

```sh
docker compose -f docker-compose.prod.yml run --rm migrate-items
docker compose -f docker-compose.prod.yml logs migrate-items migrate-web
```

## Public mode & the WEB engine (IMPORTANT)

`IA_MODE=public` is the intended setting for a public instance, and the compose file passes it to
the ITEMS API and the UI. Two things to know:

1. **The ITEMS API enforces three distinct registrable domains in public mode.** If
   `IA_BASE_URL` / `IA_REPLAY_BASE_URL` / `IA_DOWNLOAD_BASE_URL` share a site (e.g. subdomains of
   one domain, or `localhost:PORT` triples), `@ia-foss/core`'s `validateConfig` returns an *error*
   and the API exits. Use three real domains.

2. **The Python WEB engine now enforces the same rule in public mode.** `services/web` runs
   `validate_public_origins()` at import: in `IA_MODE=public` it requires `IA_BASE_URL` /
   `IA_REPLAY_BASE_URL` / `IA_DOWNLOAD_BASE_URL` to be three distinct registrable domains
   (`publicsuffix2` real PSL) over `https`, and fails closed on a bad config — mirroring the ITEMS
   API and the Caddy edge. The compose file now passes `IA_MODE` + the three origins to the
   `web-engine` container, so a correct public `.env` boots it and a misconfigured one is caught at
   startup. Replaying a saved page in public mode works (the app frames the separate replay
   address, served by pywb; rehearsed end to end on 2026-11-17). The *unmodified original bytes*
   of a capture (`/web/{timestamp}id_/{url}`) are served only on the download address, always as
   a file to save, and can be switched off with `IA_CAPTURE_EXPORT=off`.

### Rate limits are per visitor — and what that needs

In public mode the ITEMS API allows each visitor a number of requests per minute
(`IA_RATELIMIT_GLOBAL_MAX`, default 300). For that to be *per visitor*, the API has to know who
the visitor is, and it only sees the edge proxy. So:

- Caddy passes the visitor's address to the API and to the web app in a header it always
  overwrites, and the API believes that header only from the internal compose network
  (`IA_BACKEND_SUBNET`, default `172.30.250.0/24`; `IA_TRUSTED_PROXIES` follows it). The web app
  passes it on with every call it makes while answering that visitor, so browsing pages and
  fetching files draw on the same per-visitor allowance. Only the archive's own background work,
  which is done for no particular visitor, is not limited.
- **Upgrading an existing install:** the internal network now has a fixed range, so recreate it
  once: `docker compose -f docker-compose.prod.yml down` then `up -d` (volumes are kept). If the
  range clashes with something on the machine, set `IA_BACKEND_SUBNET` to a free one first.
- **Behind a CDN or another proxy (Cloudflare, a load balancer):** Caddy then sees the CDN, not
  the visitor, and every visitor arriving through one CDN node would share an allowance. Tell
  Caddy which addresses are the CDN's by adding a global block at the top of the `Caddyfile`:

  ```
  {
      servers {
          trusted_proxies static <the CDN's address ranges>
      }
  }
  ```

  Use the ranges your provider publishes, keep them current, and do not list anything else —
  whoever is listed there can claim to be any visitor.

## VPN-only self-host (single trusted user)

For a private instance reached over a VPN (Tailscale/WireGuard) rather than the public internet, use
`IA_MODE=self-host` and the `.env.selfhost.example` template:

```sh
cd deploy/compose
cp .env.selfhost.example .env
# edit .env: set IA_AUTH_SECRET (openssl rand -hex 32), POSTGRES_PASSWORD, the S3_* keys,
# and the three http://<tailnet-host>:PORT origins.
docker compose -f docker-compose.prod.yml up -d --build
```

Key differences from the public posture:

- **`IA_MODE=self-host`** — closed signup, abuse machinery off, raw capture `id_` replay works, and the
  three-distinct-site rule is a **warning** instead of a boot error, so one tailnet host with three
  ports is allowed. (The ITEMS API otherwise `process.exit(1)`s on non-distinct origins in public mode.)
- **Three ports, not three domains** — Caddy still routes by site address, so give it three distinct
  `http://<tailnet-host>:PORT` origins (e.g. `:8081/:8082/:8083`). `http://` addresses are served as
  plaintext (the VPN is the private channel); Caddy skips ACME/TLS, so `CADDY_ACME_EMAIL` stays empty.
- **Bind to the tailnet only.** Publish Caddy's ports on the VPN interface, not `0.0.0.0`, and do not add
  a public DNS record. (Three ports of one host are the *same site*, so cross-origin replay isolation is
  relaxed — fine for one trusted user, **not** for public exposure. Promoting to public = three distinct
  registrable https domains + `IA_MODE=public`.)
- **External object storage** — set `S3_*` at your provider; the bundled Garage stays disabled unless you
  start it with `--profile local-storage` (single-node, RF=1 — see below).

`IA_AUTH_SECRET` must be a unique value — **never** a shipped `.env*.example` placeholder (it signs
sessions + download tokens and wraps the per-user ias3 keypairs). Generate it with `openssl rand -hex 32`.

## Backups & restore

The prod stack does not back itself up. Before storing real data, schedule `deploy/compose/backup.sh`
(host cron). It captures the state that is **not** reconstructable — Postgres (all schemas) plus the
local `warc` and `blobs` volumes — into `backups/<UTC-timestamp>/`. Bytes already in an external S3
provider are not re-copied (that provider owns their durability). Set `BACKUP_RCLONE_REMOTE` to push the
snapshot off-box.

**Restore** (stack down, to avoid concurrent writes):

```sh
cd deploy/compose
TS=<the backup timestamp dir>
# Postgres (into a fresh/empty DB):
docker compose -f docker-compose.prod.yml up -d postgres
gunzip -c backups/$TS/postgres-*.sql.gz | \
  docker compose -f docker-compose.prod.yml exec -T postgres psql -U "${POSTGRES_USER:-ia}" "${POSTGRES_DB:-ia}"
# Volumes (one per tarball present):
for v in warc blobs; do
  [ -f backups/$TS/$v.tar.gz ] && docker run --rm \
    -v ia-foss-prod_${v}:/dst -v "$PWD/backups/$TS:/src:ro" alpine:3 \
    sh -c "cd /dst && tar -xzf /src/$v.tar.gz"
done
```

**The restore path is only real once you have run it** against a throwaway stack — do that before trusting
the instance with data you can't lose (Phase C gate).

## Smoke test (local, no real domains)

To prove the wiring without public DNS/TLS, point the three origins at distinct local ports and run
in `self-host` mode (so the distinct-site rule is a warning, not a boot error):

```sh
cd deploy/compose
cat > .env <<'EOF'
IA_MODE=self-host
IA_BASE_URL=http://localhost:8081
IA_REPLAY_BASE_URL=http://localhost:8082
IA_DOWNLOAD_BASE_URL=http://localhost:8083
IA_AUTH_SECRET=0123456789012345678901234567890123456789
POSTGRES_PASSWORD=ia
S3_ACCESS_KEY_ID=test
S3_SECRET_ACCESS_KEY=test
CADDY_ACME_EMAIL=
EOF
docker compose -f docker-compose.prod.yml up -d --build
curl -s http://localhost:8081/            # APP (Next.js) via Caddy
curl -s http://localhost:8083/healthz     # ITEMS API via the download origin
docker compose -f docker-compose.prod.yml down -v
```

(With `http://host:PORT` site addresses Caddy serves plaintext on those ports and skips ACME.)

### Rehearsing public mode on one machine

Public mode refuses to start unless the three addresses are https and on three different
registrable domains, so the test above cannot show it. It can still be rehearsed without touching
real DNS or certificates:

1. Use three reserved names on three different domains — `https://app.example.com:8081`,
   `https://replay.example.net:8082`, `https://dl.example.org:8083` — with `IA_MODE=public`.
   (Names under one made-up ending such as `.test` or `.localhost` count as one domain and are
   refused.)
2. Have Caddy sign its own certificates: put a copy of the `Caddyfile` with
   `{ local_certs }` as its first block in place of the original (a compose override mounting
   it over `/etc/caddy/Caddyfile` is enough), and publish the three ports.
3. Reach it with the names pinned to this machine and the self-signed certificate accepted:
   `curl -k --resolve app.example.com:8081:127.0.0.1 https://app.example.com:8081/`.
4. No mail server is needed: the confirmation link for a new account is written to the `web`
   service's log.

This was run on 2026-11-17: sign-up, confirmation, upload, Save Page Now and replay on the
separate replay address all worked. It does not test real certificates, real mail, or load.
