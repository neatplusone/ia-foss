-- AlterTable
ALTER TABLE "auth"."user" ADD COLUMN     "bio" TEXT,
ADD COLUMN     "username" TEXT;

-- AlterTable
ALTER TABLE "items"."item" ADD COLUMN     "downloadCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "favoriteCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "viewCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "items"."item_file" ADD COLUMN     "downloadCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "items"."favorite" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "favorite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."download_event" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "download_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "favorite_userId_idx" ON "items"."favorite"("userId");

-- CreateIndex
CREATE INDEX "favorite_itemId_idx" ON "items"."favorite"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "favorite_userId_itemId_key" ON "items"."favorite"("userId", "itemId");

-- CreateIndex
CREATE INDEX "download_event_itemId_idx" ON "items"."download_event"("itemId");

-- CreateIndex
CREATE INDEX "download_event_createdAt_idx" ON "items"."download_event"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "user_username_key" ON "auth"."user"("username");

-- CreateIndex
CREATE INDEX "item_createdById_idx" ON "items"."item"("createdById");

-- AddForeignKey
ALTER TABLE "items"."favorite" ADD CONSTRAINT "favorite_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."favorite" ADD CONSTRAINT "favorite_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."download_event" ADD CONSTRAINT "download_event_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

