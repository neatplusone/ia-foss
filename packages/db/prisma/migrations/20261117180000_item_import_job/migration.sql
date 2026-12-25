-- Imports of archive.org items started from the web page: one row per request, with progress.
CREATE TABLE "items"."item_import_job" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "originalsOnly" BOOLEAN NOT NULL DEFAULT false,
    "visibility" TEXT NOT NULL DEFAULT 'public',
    "filesTotal" INTEGER NOT NULL DEFAULT 0,
    "filesDone" INTEGER NOT NULL DEFAULT 0,
    "filesFailed" INTEGER NOT NULL DEFAULT 0,
    "bytesTotal" BIGINT NOT NULL DEFAULT 0,
    "bytesDone" BIGINT NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "item_import_job_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "item_import_job_status_createdAt_idx" ON "items"."item_import_job"("status", "createdAt");
CREATE INDEX "item_import_job_requestedById_createdAt_idx" ON "items"."item_import_job"("requestedById", "createdAt");
