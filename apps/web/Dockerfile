# syntax=docker/dockerfile:1.7
# -----------------------------------------------------------------------------
# APP origin — Next.js 14 UI (@ia-foss/web) — production image.
#
# Build context MUST be the repo root (pnpm workspace). In docker-compose.prod.yml:
#   build.context: ../..   build.dockerfile: apps/web/Dockerfile
#
# Uses Next.js standalone output (next.config.mjs sets output:'standalone'): the
# build emits .next/standalone (server.js + minimal node_modules) which we copy
# into a slim non-root runtime. The app is server-rendered (force-dynamic) and
# reads IA_* env at RUNTIME, so these are intentionally NOT baked at build time.
# Ignore file: apps/web/Dockerfile.dockerignore (context = repo root).
# -----------------------------------------------------------------------------
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
# openssl + ca-certificates: the web app talks to Postgres itself (accounts, sessions, favourites)
# through Prisma, whose query engine needs libssl — at build time (to pick the matching engine)
# and at run time. Without it every sign-in fails.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json turbo.json tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

FROM deps AS build
ENV NEXT_TELEMETRY_DISABLED=1
# Which commit this is and when it was made (CI passes both; the image has no .git to ask). Shown
# to administrators as the version; without them the time of the build is shown instead.
ARG IA_BUILD_COMMIT=
ARG IA_BUILD_COMMIT_TIME=
ENV IA_BUILD_COMMIT=$IA_BUILD_COMMIT IA_BUILD_COMMIT_TIME=$IA_BUILD_COMMIT_TIME
# @ia-foss/web imports @ia-foss/core (and db types) — build its workspace deps too.
COPY packages/core packages/core
COPY packages/db packages/db
COPY apps/web apps/web
RUN pnpm --filter "@ia-foss/web..." build

# --- runtime: slim, non-root; standalone server ------------------------------
FROM base AS runtime
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
WORKDIR /app
# Standalone bundle carries server.js + the traced node_modules. Static assets and
# the public/ dir are not included by standalone and must be copied alongside.
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
# Files served as they are (the PDF viewer's worker script). Without them every PDF fails to open.
COPY --from=build /app/apps/web/public ./apps/web/public
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# standalone emits server.js at the workspace-relative path of the app.
CMD ["node", "apps/web/server.js"]
