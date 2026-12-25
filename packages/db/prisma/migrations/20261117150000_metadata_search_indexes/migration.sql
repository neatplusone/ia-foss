-- Search by field (subject:"x", creator:"x", language:x) compares values ignoring case and
-- surrounding white space. Without an index on exactly that form, every such search reads the
-- whole table. A HASH index, like the one on the plain value: it has no size limit per entry, so
-- a very long description can never make a write fail (see 20261117130000).
-- The expression must stay identical to FIELD_NORM_SQL in apps/api/src/repo/prisma.ts.
CREATE INDEX "metadata_field_norm_value_idx" ON "items"."metadata_field"
  USING HASH (lower(btrim("value", E' \t\n\r\f\013')));

-- One item's values for one field, in order: the per-item checks of every field filter, the facet
-- counts, and the "first year/date" lookup. Replaces the index on the item alone.
CREATE INDEX "metadata_field_itemId_key_idx_idx" ON "items"."metadata_field" ("itemId", "key", "idx");
DROP INDEX "items"."metadata_field_itemId_idx";

-- NOTE for a large existing archive: building these holds off writes to this table while it
-- runs (minutes at tens of millions of rows). Run the upgrade in a quiet period.
