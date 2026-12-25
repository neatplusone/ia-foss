-- Requests from the public to stop showing saved web pages. A request only waits here for the
-- people running the archive; it hides nothing by itself.
CREATE TABLE "items"."web_removal_request" (
    "id" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "extent" TEXT NOT NULL DEFAULT 'page',
    "relation" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "contact" TEXT,
    "visitor" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "web_removal_request_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "web_removal_request_status_createdAt_idx" ON "items"."web_removal_request"("status", "createdAt");
CREATE INDEX "web_removal_request_visitor_createdAt_idx" ON "items"."web_removal_request"("visitor", "createdAt");
