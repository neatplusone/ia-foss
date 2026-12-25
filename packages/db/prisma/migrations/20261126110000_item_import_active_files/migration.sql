-- The files an item import is downloading right now, with how much of each has arrived and how
-- fast (`[{name, size, got, bps}]`), so the import page can tell slow from stuck. Empty when the
-- import is not running. Additive, non-breaking.
-- AlterTable
ALTER TABLE "items"."item_import_job" ADD COLUMN     "activeFiles" JSONB;
