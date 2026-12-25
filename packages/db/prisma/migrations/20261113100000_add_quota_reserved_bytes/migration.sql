-- Staged quota reservation (session-subsystem addendum §SESSION-04): a per-user counter of
-- outstanding reservations for in-flight uploads, held BEFORE a content-addressed blob is sealed
-- and released on failure. Additive, non-breaking: defaults to 0 for every existing row.
-- AlterTable
ALTER TABLE "items"."quota" ADD COLUMN     "reservedBytes" BIGINT NOT NULL DEFAULT 0;
