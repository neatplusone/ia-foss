# IA-FOSS

A self-hostable web archive and digital library, in the spirit of archive.org: save web pages and
replay them as they were on any captured day, and keep files as items with their own pages,
players and viewers. It speaks archive.org's APIs, so the `ia` command-line tool and the
`internetarchive` Python library can upload to it.

[![IA-FOSS walkthrough video](docs/assets/walkthrough.jpg)](https://vidd.la/v/3sFwL9inFL)

▶ [Watch the walkthrough](https://vidd.la/v/3sFwL9inFL)

> IA-FOSS is an independent project. It is not affiliated with, or endorsed by, the Internet
> Archive. "Internet Archive" and "Wayback Machine" are the Internet Archive's names; they appear
> here to describe compatibility.

## What it does

**Web pages (the Wayback side)**

- Save a page from the browser (`/save`), with options as on archive.org, or import your own
  `.warc` / `.wacz` captures ([guide](docs/guides/web-captures.md)).
- Import a site's history from web.archive.org: a URL or pattern plus a date range.
- Replay any capture at its timestamp in an isolated frame, with a calendar of captures, site
  search and a diff between two captures.

**Items (the files side)**

- Upload in the browser or over archive.org's S3-style API (`ia upload`, `internetarchive`),
  with checksums kept for every file.
- Item pages with a book viewer for PDFs (two-page spreads, search inside), audio and video
  players, file listings and archive browsing; thumbnails, waveforms and full text are derived
  automatically.
- Copy items over from archive.org; edit metadata in a form or as XML; item history.
- Search, collections, favorites, public / unlisted / private items.

**Running it**

- One codebase, two modes: `IA_MODE=self-host` (closed, for you and the people you invite) or
  `IA_MODE=public` (open sign-up, quotas, moderation, removal requests).
- Accounts, staff roles, an admin area (items, sites, storage, activity, mail).
- Files in any S3-compatible storage (Garage, Backblaze B2, Cloudflare R2, AWS, …) or on local disk.

## Status

IA-FOSS is stable and in production use.
It was built with the assistance of AI coding agents for writing and reviewing code;
the design notes in [docs/design/](docs/design/) show how.

## Deploy

Docker Compose files and a step-by-step guide are in [deploy/](deploy/README.md):
production behind Caddy with three origins (app, replay, downloads), or a VPN-only single-user
setup. [deploy/AFTER-INSTALL.md](deploy/AFTER-INSTALL.md) covers the first hour.

## Architecture

```
apps/web        Next.js: every page, sign-in, upload, admin, the replay frame
apps/api        Fastify: items, IAS3 (archive.org S3 API), metadata, downloads, derivatives
packages/core   Shared types, config, validation
packages/db     Prisma schema and migrations (Postgres)
services/web    Python (FastAPI): the web-archive engine: WARC ingest, CDX index, backfill, saving pages
services/shot   Headless Chromium screenshot service, reachable only through a filtering proxy
deploy/         Compose files, Caddy, pywb config and templates
docs/           CONTRACT.md (the wire and data contract), design notes, guides
```

Replay is served by [pywb](https://github.com/webrecorder/pywb), on its own origin. Postgres
holds the index, metadata and job state, Redis queues the derive jobs, and file bytes live in
object storage.

## Develop

Needs Node.js 20.11+ with pnpm 9, Python 3.13 and Docker.

```bash
# backing services: postgres, redis, garage, pywb, mailpit (bound to 127.0.0.1)
docker compose -f deploy/compose/docker-compose.yml up -d

cp .env.example .env          # then fill in the secrets
pnpm install
pnpm -F @ia-foss/db db:generate
pnpm build
pnpm test

# the Python web engine
cd services/web
python3 -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'
pytest -q
```

## Security

Please report vulnerabilities privately via GitHub's vulnerability reporting — see
[SECURITY.md](SECURITY.md).

## License

AGPL-3.0-or-later, see [LICENSE](LICENSE). A few copied files keep their own licenses; see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Copyright © 2026 the IA-FOSS authors.
