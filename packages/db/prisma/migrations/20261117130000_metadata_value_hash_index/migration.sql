-- A description (or any other field) longer than a few kilobytes could not be saved at all: the
-- ordered index on (key, value) has a hard limit on how large one entry may be, and the database
-- refused the whole write ("index row requires N bytes, maximum size is 8191").
--
-- Every lookup on a value is an exact match ("which items are in collection X"), which a hash
-- index answers just as well and which has no size limit. The key is checked on the rows found.

-- DropIndex
DROP INDEX "items"."metadata_field_key_value_idx";

-- CreateIndex
CREATE INDEX "metadata_field_value_idx" ON "items"."metadata_field" USING HASH ("value");
