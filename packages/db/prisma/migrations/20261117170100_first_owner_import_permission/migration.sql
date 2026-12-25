-- An archive that already has administrators but no owner: its OLDEST administrator becomes the
-- owner (normally the person who set the archive up). The others stay administrators. Change it
-- afterwards on the Users screen, or with the create-admin tool (--role owner).
UPDATE "auth"."user" SET "role" = 'owner'
WHERE "id" = (
  SELECT "id" FROM "auth"."user" WHERE "role" = 'admin' ORDER BY "createdAt", "id" LIMIT 1
)
AND NOT EXISTS (SELECT 1 FROM "auth"."user" WHERE "role" = 'owner');

-- A permission an administrator can give to an ordinary account: import from archive.org.
ALTER TABLE "auth"."user" ADD COLUMN "mayImport" BOOLEAN NOT NULL DEFAULT false;
