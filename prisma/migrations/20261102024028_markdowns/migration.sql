-- AlterTable
ALTER TABLE "SyncRun" ADD COLUMN "heartbeatAt" DATETIME;

-- CreateTable
CREATE TABLE "MarkdownBatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    "status" TEXT NOT NULL,
    "percent" INTEGER NOT NULL,
    "rounding" TEXT NOT NULL DEFAULT '99',
    "note" TEXT,
    "appliedAt" DATETIME,
    "appliedBy" TEXT,
    "revertedAt" DATETIME,
    "heartbeatAt" DATETIME,
    "stats" TEXT,
    "error" TEXT
);

-- CreateTable
CREATE TABLE "MarkdownLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "variantTitle" TEXT NOT NULL,
    "tier" INTEGER NOT NULL,
    "costCents" INTEGER,
    "oldPriceCents" INTEGER NOT NULL,
    "oldCompareCents" INTEGER,
    "newPriceCents" INTEGER NOT NULL,
    "newCompareCents" INTEGER,
    "status" TEXT NOT NULL,
    "message" TEXT,
    "appliedAt" DATETIME,
    CONSTRAINT "MarkdownLine_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "MarkdownBatch" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MarkdownState" (
    "productId" TEXT NOT NULL PRIMARY KEY,
    "tier" INTEGER NOT NULL,
    "lastBatchId" TEXT NOT NULL,
    "lastAppliedAt" DATETIME NOT NULL
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_StyleRow" (
    "productId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "vendor" TEXT NOT NULL,
    "productType" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "onHand" INTEGER NOT NULL,
    "available" INTEGER NOT NULL,
    "costCents" INTEGER NOT NULL,
    "retailCents" INTEGER NOT NULL,
    "sold30" INTEGER NOT NULL,
    "sold90" INTEGER NOT NULL,
    "sellThrough30" REAL,
    "sellThrough90" REAL,
    "weeksOfSupply" REAL,
    "ageDays" INTEGER,
    "ageEstimated" BOOLEAN NOT NULL,
    "oldestAgeDays" INTEGER,
    "newestAgeDays" INTEGER,
    "agedCostCents" INTEGER NOT NULL DEFAULT 0,
    "bandCostCents" TEXT NOT NULL DEFAULT '{}',
    "estimatedShare" REAL NOT NULL DEFAULT 0,
    "preRelease" BOOLEAN NOT NULL DEFAULT false,
    "avgPriceCents" INTEGER NOT NULL DEFAULT 0,
    "bucket" TEXT NOT NULL,
    "isDead" BOOLEAN NOT NULL,
    "stockoutVariants" INTEGER NOT NULL,
    "lowStockVariants" INTEGER NOT NULL,
    "brokenRun" BOOLEAN NOT NULL,
    "expectedSizes" INTEGER NOT NULL,
    "inStockSizes" INTEGER NOT NULL,
    "missingCost" BOOLEAN NOT NULL,
    "computedAt" DATETIME NOT NULL,

    PRIMARY KEY ("productId", "locationId")
);
INSERT INTO "new_StyleRow" ("ageDays", "ageEstimated", "available", "brokenRun", "bucket", "computedAt", "costCents", "expectedSizes", "inStockSizes", "isDead", "locationId", "lowStockVariants", "missingCost", "onHand", "productId", "productType", "retailCents", "sellThrough30", "sellThrough90", "sold30", "sold90", "status", "stockoutVariants", "title", "vendor", "weeksOfSupply") SELECT "ageDays", "ageEstimated", "available", "brokenRun", "bucket", "computedAt", "costCents", "expectedSizes", "inStockSizes", "isDead", "locationId", "lowStockVariants", "missingCost", "onHand", "productId", "productType", "retailCents", "sellThrough30", "sellThrough90", "sold30", "sold90", "status", "stockoutVariants", "title", "vendor", "weeksOfSupply" FROM "StyleRow";
DROP TABLE "StyleRow";
ALTER TABLE "new_StyleRow" RENAME TO "StyleRow";
CREATE INDEX "StyleRow_locationId_idx" ON "StyleRow"("locationId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "MarkdownLine_batchId_idx" ON "MarkdownLine"("batchId");

-- CreateIndex
CREATE INDEX "MarkdownLine_productId_idx" ON "MarkdownLine"("productId");
