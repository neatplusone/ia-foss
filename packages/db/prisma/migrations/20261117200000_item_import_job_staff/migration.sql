-- Whether the import was asked for by staff (who may add to an item someone else owns). Kept on
-- the job so the rule is applied again when the import actually runs, not only when it is queued.
ALTER TABLE "items"."item_import_job" ADD COLUMN "asStaff" BOOLEAN NOT NULL DEFAULT false;
