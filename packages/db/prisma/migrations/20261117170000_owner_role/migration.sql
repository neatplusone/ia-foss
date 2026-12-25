-- A role above administrator. Only an owner can make or unmake administrators and owners, so a
-- newly made administrator cannot take the archive away from the person who appointed them.
-- (Added alone: a new enum value cannot be used in the transaction that adds it.)
ALTER TYPE "auth"."Role" ADD VALUE IF NOT EXISTS 'owner' BEFORE 'admin';
