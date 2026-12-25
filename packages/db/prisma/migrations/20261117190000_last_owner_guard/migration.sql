-- The archive always keeps an owner, whatever asks for the change (the Users screen, deleting
-- one's own account, the command-line tool, a manual query). Taking the same lock as the Users
-- screen makes two simultaneous changes wait for each other, so each sees the other's result.
CREATE OR REPLACE FUNCTION "auth"."keep_an_owner"() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('account-admin', 0));
  IF NOT EXISTS (SELECT 1 FROM "auth"."user" WHERE "role" = 'owner' AND "id" <> OLD."id") THEN
    RAISE EXCEPTION 'This is the only owner of the archive. Make someone else an owner first.'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "user_keep_an_owner_on_delete"
  BEFORE DELETE ON "auth"."user"
  FOR EACH ROW WHEN (OLD."role" = 'owner')
  EXECUTE FUNCTION "auth"."keep_an_owner"();

CREATE TRIGGER "user_keep_an_owner_on_demote"
  BEFORE UPDATE OF "role" ON "auth"."user"
  FOR EACH ROW WHEN (OLD."role" = 'owner' AND NEW."role" <> 'owner')
  EXECUTE FUNCTION "auth"."keep_an_owner"();
