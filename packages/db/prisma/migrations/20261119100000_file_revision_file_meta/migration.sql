-- Per-file descriptive fields kept from an import (archive.org's per-file `title`, `track`, `length`,
-- `artist`, `album`, `creator`, `bitrate`, `height`, `width`, `rotation`, `original`): a small flat
-- JSON object of short strings, allow-listed by the importer. `/metadata` hands them back in each
-- `files[]` entry, so an imported album shows its track titles and lengths at once.
-- Additive, non-breaking: null for every existing row (no backfill; a re-import fills it in).
-- AlterTable
ALTER TABLE "items"."file_revision" ADD COLUMN     "fileMeta" JSONB;
