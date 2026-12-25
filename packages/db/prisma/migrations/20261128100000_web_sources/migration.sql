-- Who sent a file revision's bytes (an upload with its key, or the import it asked for), and the
-- WARC files whose pages the web archive was asked to show (CONTRACT §11.1). Additive.
-- AlterTable
ALTER TABLE "items"."file_revision" ADD COLUMN     "uploadedById" TEXT;

-- CreateTable
CREATE TABLE "items"."web_source" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "desired" TEXT NOT NULL DEFAULT 'publish',
    "visibility" TEXT NOT NULL DEFAULT 'private',
    "webState" TEXT NOT NULL DEFAULT 'unreached',
    "pages" INTEGER,
    "note" TEXT,
    "sendTries" INTEGER NOT NULL DEFAULT 0,
    "ackGeneration" INTEGER NOT NULL DEFAULT 0,
    "ackAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "web_source_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_source_revisionId_key" ON "items"."web_source"("revisionId");

-- CreateIndex
CREATE INDEX "web_source_itemId_idx" ON "items"."web_source"("itemId");

-- CreateIndex
CREATE INDEX "web_source_desired_idx" ON "items"."web_source"("desired");
