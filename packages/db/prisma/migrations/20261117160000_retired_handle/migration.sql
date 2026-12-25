-- A page address (@handle) someone used before. It is never handed to anyone else: links to the
-- old address keep pointing at the same person (or at nobody, once the account is gone).
CREATE TABLE "auth"."retired_handle" (
    "handle" TEXT NOT NULL,
    "userId" TEXT,
    "retiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "retired_handle_pkey" PRIMARY KEY ("handle")
);
CREATE INDEX "retired_handle_userId_retiredAt_idx" ON "auth"."retired_handle"("userId", "retiredAt");
ALTER TABLE "auth"."retired_handle" ADD CONSTRAINT "retired_handle_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
