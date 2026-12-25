-- A person's own archive.org upload keys (the secret sealed with this archive's secret), and the
-- queue of items being sent to archive.org on their behalf.
CREATE TABLE "items"."archive_org_account" (
    "userId" TEXT NOT NULL,
    "accessKey" TEXT NOT NULL,
    "secretSealed" TEXT NOT NULL,
    "label" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "archive_org_account_pkey" PRIMARY KEY ("userId"),
    -- removed with the account, whatever code path deletes it
    CONSTRAINT "archive_org_account_user_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE
);
CREATE TABLE "items"."item_push_job" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "removeExtra" BOOLEAN NOT NULL DEFAULT false,
    "filesTotal" INTEGER NOT NULL DEFAULT 0,
    "filesDone" INTEGER NOT NULL DEFAULT 0,
    "filesFailed" INTEGER NOT NULL DEFAULT 0,
    "filesRemoved" INTEGER NOT NULL DEFAULT 0,
    "bytesTotal" BIGINT NOT NULL DEFAULT 0,
    "bytesDone" BIGINT NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "item_push_job_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "item_push_job_status_createdAt_idx" ON "items"."item_push_job"("status", "createdAt");
CREATE INDEX "item_push_job_identifier_createdAt_idx" ON "items"."item_push_job"("identifier", "createdAt");
