# syntax=docker/dockerfile:1.7
# -----------------------------------------------------------------------------
# ITEMS engine (TypeScript / Fastify) — production image.
#
# Build context MUST be the repo root (this is a pnpm workspace: the lockfile,
# workspace manifest and the @ia-foss/core + @ia-foss/db packages all live above
# apps/api). In docker-compose.prod.yml:  build.context: ../..  build.dockerfile: apps/api/Dockerfile
#
# Multi-stage: deps+build on a full toolchain, then a slim non-root runtime that
# carries only the compiled dist + pruned production node_modules (incl. the
# generated Prisma client). The ignore file is apps/api/Dockerfile.dockerignore
# (BuildKit per-Dockerfile ignore, since the context is the repo root).
# -----------------------------------------------------------------------------
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
# openssl + ca-certificates: Prisma's query engine needs libssl at runtime.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /app

# --- ffmpeg: a small sound-only decoder for the waveform deriver -----------------
# The derive worker draws a waveform picture of every uploaded sound file
# (src/derive/derivers/waveform.ts) by running ffmpeg on it (src/derive/ffmpeg.ts).
# Uploads are untrusted, so this is NOT Debian's ffmpeg (200 packages, +481 MB, every
# container/codec/protocol ever written): it is built here from the pinned release
# with everything switched off except what decoding sound to raw samples needs. No
# network code, no playlists, no video, no devices: what is not compiled in cannot be
# reached by a crafted file. The result is one binary of a few MB.
# To update: change FFMPEG_VERSION and FFMPEG_SHA256 together (release tarballs and
# their signatures: https://ffmpeg.org/releases/, signed by the FFmpeg release key
# FCF9 86EA 15E6 E293 A564 4F10 B432 2F04 D676 58D8), then rebuild.
FROM base AS ffmpeg
ARG FFMPEG_VERSION=8.1.3
ARG FFMPEG_SHA256=7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential nasm curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL -o ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
 && echo "${FFMPEG_SHA256}  ffmpeg.tar.xz" | sha256sum -c - \
 && tar -xJf ffmpeg.tar.xz --strip-components=1 \
 && ./configure \
      --prefix=/opt/ffmpeg \
      --disable-everything --disable-autodetect --disable-network \
      --disable-doc --disable-debug --disable-ffplay --disable-ffprobe \
      --disable-avdevice --disable-swscale \
      --enable-protocol=file,pipe \
      --enable-demuxer=mp3,flac,wav,ogg,mov,aac,asf \
      --enable-parser=mpegaudio,flac,vorbis,opus,aac \
      --enable-decoder=mp3,mp3float,mp2,mp2float,flac,vorbis,opus,aac,alac \
      --enable-decoder=wmav1,wmav2,wmapro,wmalossless \
      --enable-decoder=pcm_u8,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le,pcm_s16be,pcm_s24be \
      --enable-decoder=pcm_alaw,pcm_mulaw,adpcm_ms,adpcm_ima_wav \
      --enable-filter=aresample,aformat,anull \
      --enable-encoder=pcm_s16le --enable-muxer=pcm_s16le \
 && make -j"$(nproc)" ffmpeg \
 && strip ffmpeg \
 && ./ffmpeg -hide_banner -version | head -n 1 \
 && install -D -m 0755 ffmpeg /opt/ffmpeg/bin/ffmpeg

# --- deps: install the full workspace (dev deps included) for the build --------
FROM base AS deps
# Manifests first so the install layer caches across source edits.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json turbo.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

# --- build: compile core -> db (prisma generate) -> api -----------------------
FROM deps AS build
COPY packages/core packages/core
COPY packages/db packages/db
COPY apps/api apps/api
# `...` pulls in @ia-foss/api's workspace deps; @ia-foss/db's build runs `prisma generate`.
RUN pnpm --filter "@ia-foss/api..." build

# Produce a self-contained, production-only deployment of the API (+ its workspace
# deps) under /app/out, with a flat node_modules. `pnpm deploy` injects the linked
# workspace packages, so @ia-foss/core and @ia-foss/db (incl. its dist) come along.
RUN pnpm --filter "@ia-foss/api" deploy --prod /app/out
# Prisma's generated client (`.prisma/client`, incl. the query-engine .so) lives beside
# @prisma/client in the build's pnpm virtual store; `pnpm deploy --prod` carries the
# @prisma/client package but NOT that generated sibling, so the runtime import throws
# "@prisma/client did not initialize yet". @prisma/client resolves `.prisma/client`
# relative to its own location, so the generated dir must be placed as a sibling in
# EVERY node_modules that holds an @prisma/client in the deployed output.
RUN set -eux; \
    gen="$(find /app/node_modules -type d -path '*/.prisma/client' 2>/dev/null | head -n1)"; \
    test -n "$gen"; \
    for pc in $(find /app/out/node_modules -type d -path '*/@prisma/client' 2>/dev/null); do \
      nm="$(dirname "$(dirname "$pc")")"; \
      rm -rf "$nm/.prisma/client"; \
      mkdir -p "$nm/.prisma"; \
      cp -R "$gen" "$nm/.prisma/client"; \
    done; \
    find /app/out/node_modules -type d -path '*/.prisma/client' -print

# --- runtime: slim, non-root --------------------------------------------------
FROM base AS runtime
ENV NODE_ENV=production
# apps/api listens on $PORT (defaults to 8080 in src/index.ts); 0.0.0.0 host.
ENV PORT=8080
WORKDIR /app
COPY --from=build /app/out /app
# The sound decoder built above (the derive worker runs this same image).
COPY --from=ffmpeg /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg
# Item files (or, with IA_BLOB_BACKEND=s3, uploads in flight) are written here as `node`. A NEW
# named volume mounted at this path takes this ownership; without it every upload fails with
# EACCES. (An existing root-owned volume needs a one-off `chown -R 1000:1000`.)
RUN mkdir -p /data/blobs && chown node:node /data/blobs
USER node
EXPOSE 8080
# dumb healthcheck hits the engine's own /healthz.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]

# --- migrate: one-shot Prisma migration runner (ITEMS schema) -----------------
# The slim runtime drops the Prisma CLI (a devDependency) and the schema/migrations,
# so migrations run from the full `build` stage instead, which carries all three.
# Referenced by the `migrate-items` one-shot service in docker-compose.prod.yml
# (build.target: migrate). DATABASE_URL is supplied at run time by that service.
# `restart: "no"` + `service_completed_successfully` gate the app on a clean exit 0.
FROM build AS migrate
CMD ["pnpm", "--filter", "@ia-foss/db", "db:deploy"]
