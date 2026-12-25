-- Whether the item's mediatype was chosen by nobody (an upload that sent none, such as rclone or a
-- bare `ia upload`). While true, the engine works the kind out again from the item's own files each
-- time they change; choosing the kind on the Manage page clears it.
-- Additive, non-breaking: false for every existing row (no backfill — an existing "data" item may
-- have been filed that way on purpose, or imported so from archive.org).
-- AlterTable
ALTER TABLE "items"."item" ADD COLUMN     "mediatypeGuessed" BOOLEAN NOT NULL DEFAULT false;
