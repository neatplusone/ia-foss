#!/usr/bin/env bash
# =============================================================================
# IA-FOSS backup — Postgres logical dump + the local object/archive volumes.
#
# What it captures (the state that is NOT reconstructable):
#   - Postgres (all schemas: auth, items, web)  -> pg_dump, gzip
#   - the `blobs` volume (ITEMS payloads when NOT using external S3)
#   - the `warc` volume  (WEB-engine capture bytes)
# Object bytes stored in an EXTERNAL S3 provider are already off-box and are NOT
# re-copied here (that provider owns their durability); only the local volumes are.
#
# Output: ./backups/<UTC-timestamp>/ with the dump + volume tarballs + a manifest.
# Optional off-box copy: set BACKUP_RCLONE_REMOTE (e.g. "s4:ia-foss-backups") and
# the script runs `rclone copy` of the snapshot dir to that remote.
#
# Run from deploy/compose/ with the stack up:  ./backup.sh
# Schedule via host cron, e.g. daily 03:15:  15 3 * * * cd /path/deploy/compose && ./backup.sh >>backup.log 2>&1
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")"
COMPOSE="docker compose -f docker-compose.prod.yml"
PROJECT="${COMPOSE_PROJECT_NAME:-ia-foss-prod}"   # compose `name:` in docker-compose.prod.yml
TS="$(date -u +%Y-%m-%dT%H%M%SZ)"                 # 24h UTC, YYYY-MM-DD
OUT="backups/${TS}"

# POSTGRES_* come from .env (same file compose reads).
if [ -f .env ]; then set -a; . ./.env; set +a; fi
: "${POSTGRES_USER:=ia}"; : "${POSTGRES_DB:=ia}"

mkdir -p "${OUT}"
echo "[backup] ${TS} -> ${OUT}"

# 1) Postgres logical dump (streamed through the running container; no tooling on host).
echo "[backup] pg_dump ${POSTGRES_DB}"
${COMPOSE} exec -T postgres pg_dump -U "${POSTGRES_USER}" "${POSTGRES_DB}" \
  | gzip -c > "${OUT}/postgres-${POSTGRES_DB}.sql.gz"

# 2) Local named volumes -> tarballs, via a throwaway alpine helper (read-only mounts).
for vol in warc blobs; do
  name="${PROJECT}_${vol}"
  if docker volume inspect "${name}" >/dev/null 2>&1; then
    echo "[backup] volume ${name}"
    docker run --rm -v "${name}:/src:ro" -v "$(pwd)/${OUT}:/dst" alpine:3 \
      tar -C /src -czf "/dst/${vol}.tar.gz" . || { echo "[backup] WARN: ${vol} tar failed"; }
  else
    echo "[backup] skip ${name} (no such volume — external storage or not created yet)"
  fi
done

# 3) Manifest for restore sanity.
{
  echo "timestamp=${TS}"
  echo "project=${PROJECT}"
  echo "postgres_db=${POSTGRES_DB}"
  ls -la "${OUT}"
} > "${OUT}/MANIFEST.txt"

# 4) Optional off-box copy (durability for the dump itself).
if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
  echo "[backup] rclone copy -> ${BACKUP_RCLONE_REMOTE}/${TS}"
  rclone copy "${OUT}" "${BACKUP_RCLONE_REMOTE}/${TS}"
fi

echo "[backup] done: ${OUT}"
echo "[backup] RESTORE: see deploy/README.md 'Backups & restore' — restore is UNVERIFIED until you"
echo "[backup] run it once against a throwaway stack (Phase C gate)."
