-- Importing everything one archive.org account uploaded: one row per person and account, with the
-- counts of the latest check. The items themselves are ordinary item imports that point here.
CREATE TABLE "items"."account_import" (
    "id" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "handleKey" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "asStaff" BOOLEAN NOT NULL DEFAULT false,
    "originalsOnly" BOOLEAN NOT NULL DEFAULT false,
    "visibility" TEXT NOT NULL DEFAULT 'public',
    "status" TEXT NOT NULL DEFAULT 'queued',
    "found" INTEGER NOT NULL DEFAULT 0,
    "alreadyHere" INTEGER NOT NULL DEFAULT 0,
    "imported" INTEGER NOT NULL DEFAULT 0,
    "missing" INTEGER NOT NULL DEFAULT 0,
    "listed" INTEGER NOT NULL DEFAULT 0,
    "cutShort" TEXT,
    "stoppedWhy" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastCheckedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "account_import_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "account_import_requestedById_handleKey_key" ON "items"."account_import"("requestedById", "handleKey");
CREATE INDEX "account_import_status_checkStartedAt_idx" ON "items"."account_import"("status", "checkStartedAt");

ALTER TABLE "items"."item_import_job" ADD COLUMN "accountImportId" TEXT;
CREATE INDEX "item_import_job_accountImportId_createdAt_idx" ON "items"."item_import_job"("accountImportId", "createdAt");
