-- CreateTable
CREATE TABLE "items"."list" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "visibility" TEXT NOT NULL DEFAULT 'private',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "list_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items"."list_item" (
    "id" TEXT NOT NULL,
    "listId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "list_item_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "list_userId_idx" ON "items"."list"("userId");

-- CreateIndex
CREATE INDEX "list_item_listId_idx" ON "items"."list_item"("listId");

-- CreateIndex
CREATE INDEX "list_item_itemId_idx" ON "items"."list_item"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "list_item_listId_itemId_key" ON "items"."list_item"("listId", "itemId");

-- AddForeignKey
ALTER TABLE "items"."list" ADD CONSTRAINT "list_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."list_item" ADD CONSTRAINT "list_item_listId_fkey" FOREIGN KEY ("listId") REFERENCES "items"."list"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."list_item" ADD CONSTRAINT "list_item_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;
