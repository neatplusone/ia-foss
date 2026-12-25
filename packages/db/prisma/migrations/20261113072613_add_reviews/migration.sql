-- AlterTable
ALTER TABLE "items"."item" ADD COLUMN     "reviewCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "items"."review" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "review_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "review_itemId_idx" ON "items"."review"("itemId");

-- CreateIndex
CREATE INDEX "review_userId_idx" ON "items"."review"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "review_userId_itemId_key" ON "items"."review"("userId", "itemId");

-- AddForeignKey
ALTER TABLE "items"."review" ADD CONSTRAINT "review_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items"."review" ADD CONSTRAINT "review_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"."item"("id") ON DELETE CASCADE ON UPDATE CASCADE;
