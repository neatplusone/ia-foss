-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "auth";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "items";

-- CreateEnum
CREATE TYPE "auth"."Role" AS ENUM ('admin', 'moderator', 'uploader', 'viewer');

-- CreateEnum
CREATE TYPE "items"."MediaType" AS ENUM ('texts', 'movies', 'audio', 'image', 'software', 'data', 'web', 'collection');

-- CreateEnum
CREATE TYPE "items"."Visibility" AS ENUM ('public', 'unlisted', 'private');

-- CreateEnum
CREATE TYPE "items"."ItemState" AS ENUM ('draft', 'active', 'darked');

-- CreateEnum
CREATE TYPE "items"."FileSource" AS ENUM ('original', 'derivative');

-- CreateEnum
CREATE TYPE "items"."FileState" AS ENUM ('uploading', 'complete', 'darked');

-- CreateEnum
CREATE TYPE "items"."DeriveStatus" AS ENUM ('queued', 'running', 'completed', 'failed', 'canceled');

-- CreateEnum
CREATE TYPE "items"."TakedownStatus" AS ENUM ('open', 'upheld', 'rejected');

-- CreateTable
CREATE TABLE "auth"."user" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "image" TEXT,
    "role" "auth"."Role" NOT NULL DEFAULT 'viewer',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."session" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."account" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "scope" TEXT,
    "idToken" TEXT,
    "password" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."verification" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "verification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."org" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."membership" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "auth"."Role" NOT NULL DEFAULT 'viewer',

    CONSTRAINT "membership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."api_keypair" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accessKey" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "secretEnc" TEXT NOT NULL,
    "label" TEXT,
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "api_keypair_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."item" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "mediatype" "items"."MediaType" NOT NULL DEFAULT 'data',
    "state" "items"."ItemState" NOT NULL DEFAULT 'active',
    "visibility" "items"."Visibility" NOT NULL DEFAULT 'private',
    "itemSize" BIGINT NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."metadata_field" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "idx" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "metadata_field_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."item_file" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "currentRevisionId" TEXT,

    CONSTRAINT "item_file_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."file_revision" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "source" "items"."FileSource" NOT NULL DEFAULT 'original',
    "payloadSha256" TEXT NOT NULL,
    "md5" TEXT NOT NULL,
    "sha1" TEXT NOT NULL,
    "crc32" TEXT,
    "size" BIGINT NOT NULL,
    "format" TEXT,
    "mtime" TIMESTAMP(3),
    "derivedFromId" TEXT,
    "state" "items"."FileState" NOT NULL DEFAULT 'uploading',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "file_revision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."derive_task" (
    "id" TEXT NOT NULL,
    "taskId" BIGSERIAL NOT NULL,
    "itemId" TEXT NOT NULL,
    "cmd" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "moduleVersion" TEXT NOT NULL,
    "inputRevision" TEXT,
    "status" "items"."DeriveStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "resourceClass" TEXT NOT NULL DEFAULT 'cpu',
    "fencingToken" BIGINT,
    "leaseExpires" TIMESTAMP(3),
    "submittime" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "derive_task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."takedown" (
    "id" TEXT NOT NULL,
    "itemId" TEXT,
    "target" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "reporterEmail" TEXT,
    "status" "items"."TakedownStatus" NOT NULL DEFAULT 'open',
    "actor" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "takedown_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."quota" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "storageBytes" BIGINT NOT NULL DEFAULT 0,
    "monthlyUsage" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quota_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."audit_log" (
    "id" TEXT NOT NULL,
    "actor" TEXT,
    "action" TEXT NOT NULL,
    "target" TEXT,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_email_key" ON "auth"."user"("email");

-- CreateIndex
CREATE UNIQUE INDEX "session_token_key" ON "auth"."session"("token");

-- CreateIndex
CREATE INDEX "session_userId_idx" ON "auth"."session"("userId");

-- CreateIndex
CREATE INDEX "account_userId_idx" ON "auth"."account"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "account_providerId_accountId_key" ON "auth"."account"("providerId", "accountId");

-- CreateIndex
CREATE INDEX "verification_identifier_idx" ON "auth"."verification"("identifier");

-- CreateIndex
CREATE UNIQUE INDEX "org_slug_key" ON "auth"."org"("slug");

-- CreateIndex
CREATE INDEX "membership_userId_idx" ON "auth"."membership"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "membership_orgId_userId_key" ON "auth"."membership"("orgId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "api_keypair_accessKey_key" ON "auth"."api_keypair"("accessKey");

-- CreateIndex
CREATE INDEX "api_keypair_userId_idx" ON "auth"."api_keypair"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "item_identifier_key" ON "items"."item"("identifier");

-- CreateIndex
CREATE INDEX "item_mediatype_idx" ON "items"."item"("mediatype");

-- CreateIndex
CREATE INDEX "item_state_idx" ON "items"."item"("state");

-- CreateIndex
CREATE INDEX "item_visibility_idx" ON "items"."item"("visibility");

-- CreateIndex
CREATE INDEX "metadata_field_itemId_idx" ON "items"."metadata_field"("itemId");

-- CreateIndex
CREATE INDEX "metadata_field_key_idx" ON "items"."metadata_field"("key");

-- CreateIndex
CREATE INDEX "metadata_field_key_value_idx" ON "items"."metadata_field"("key", "value");

-- CreateIndex
CREATE UNIQUE INDEX "item_file_currentRevisionId_key" ON "items"."item_file"("currentRevisionId");

-- CreateIndex
CREATE INDEX "item_file_itemId_idx" ON "items"."item_file"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "item_file_itemId_filename_key" ON "items"."item_file"("itemId", "filename");

-- CreateIndex
CREATE INDEX "file_revision_itemId_idx" ON "items"."file_revision"("itemId");

-- CreateIndex
CREATE INDEX "file_revision_payloadSha256_idx" ON "items"."file_revision"("payloadSha256");

-- CreateIndex
CREATE UNIQUE INDEX "file_revision_fileId_revision_key" ON "items"."file_revision"("fileId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "derive_task_taskId_key" ON "items"."derive_task"("taskId");

-- CreateIndex
CREATE INDEX "derive_task_status_idx" ON "items"."derive_task"("status");

-- CreateIndex
CREATE INDEX "derive_task_itemId_idx" ON "items"."derive_task"("itemId");

-- CreateIndex
CREATE INDEX "takedown_itemId_idx" ON "items"."takedown"("itemId");

-- CreateIndex
CREATE INDEX "takedown_status_idx" ON "items"."takedown"("status");

-- CreateIndex
CREATE UNIQUE INDEX "quota_userId_key" ON "items"."quota"("userId");

-- CreateIndex
CREATE INDEX "audit_log_action_idx" ON "items"."audit_log"("action");

-- CreateIndex
CREATE INDEX "audit_log_createdAt_idx" ON "items"."audit_log"("createdAt");

-- AddForeignKey
ALTER TABLE "auth"."session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth"."account" ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth"."membership" ADD CONSTRAINT "membership_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "auth"."org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth"."membership" ADD CONSTRAINT "membership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth"."api_keypair" ADD CONSTRAINT "api_keypair_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."item" ADD CONSTRAINT "item_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "auth"."user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."metadata_field" ADD CONSTRAINT "metadata_field_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."item_file" ADD CONSTRAINT "item_file_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."item_file" ADD CONSTRAINT "item_file_currentRevisionId_fkey" FOREIGN KEY ("currentRevisionId") REFERENCES "items"."file_revision"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."file_revision" ADD CONSTRAINT "file_revision_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."file_revision" ADD CONSTRAINT "file_revision_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "items"."item_file"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."file_revision" ADD CONSTRAINT "file_revision_derivedFromId_fkey" FOREIGN KEY ("derivedFromId") REFERENCES "items"."file_revision"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."derive_task" ADD CONSTRAINT "derive_task_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."takedown" ADD CONSTRAINT "takedown_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."quota" ADD CONSTRAINT "quota_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
