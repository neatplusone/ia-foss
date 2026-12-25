# syntax=docker/dockerfile:1.7
# -----------------------------------------------------------------------------
# Screenshot worker — a pinned headless Chromium (Playwright's own image, which
# carries the browser build that matches playwright-core in package.json) and
# the small server in server.mjs. OPTIONAL: only the `screenshots` profile of
# docker-compose.prod.yml starts it. It is given no network but the gate's.
#
# Build context is services/shot.  Keep the image tag and the playwright-core
# version in package.json the SAME: the browser in the image belongs to it.
# -----------------------------------------------------------------------------
FROM mcr.microsoft.com/playwright:v1.64.1-noble
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server.mjs blocklist.txt ./
# Not root: `pwuser` comes with the image.
USER pwuser
EXPOSE 9223
HEALTHCHECK --interval=20s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.SHOT_PORT||9223)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
