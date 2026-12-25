-- An import started by an administrator can name a collection the imported items are put into.
ALTER TABLE "items"."item_import_job" ADD COLUMN "intoCollection" TEXT;
ALTER TABLE "items"."account_import" ADD COLUMN "intoCollection" TEXT;
