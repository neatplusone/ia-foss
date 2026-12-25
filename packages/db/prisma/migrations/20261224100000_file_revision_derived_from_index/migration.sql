-- Deleting a revision sets derivedFromId to NULL on the copies made from it (ON DELETE SET NULL).
-- Without an index on that column every deleted revision read the whole table: deleting an item
-- of 62,500 files (2026-12-24) ran past its 120 s and was undone. Additive.
-- CreateIndex
CREATE INDEX "file_revision_derivedFromId_idx" ON "items"."file_revision"("derivedFromId");
