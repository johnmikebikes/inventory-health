-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_VariantMetric" (
    "variantId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "onHand" INTEGER NOT NULL,
    "available" INTEGER NOT NULL,
    "costCents" INTEGER NOT NULL,
    "retailCents" INTEGER NOT NULL,
    "sold28" INTEGER NOT NULL,
    "sold30" INTEGER NOT NULL,
    "sold60" INTEGER NOT NULL,
    "sold90" INTEGER NOT NULL,
    "soldDeadWindow" INTEGER NOT NULL,
    "sellThrough30" REAL,
    "sellThrough60" REAL,
    "sellThrough90" REAL,
    "weeksOfSupply" REAL,
    "stockCycleStart" DATETIME,
    "ageDays" INTEGER,
    "ageEstimated" BOOLEAN NOT NULL,
    "agingBucket" TEXT NOT NULL,
    "oldestAgeDays" INTEGER,
    "bandUnits" TEXT NOT NULL DEFAULT '{}',
    "estimatedUnits" INTEGER NOT NULL DEFAULT 0,
    "isDead" BOOLEAN NOT NULL,
    "isStockout" BOOLEAN NOT NULL,
    "isLowStock" BOOLEAN NOT NULL,
    "computedAt" DATETIME NOT NULL,

    PRIMARY KEY ("variantId", "locationId"),
    CONSTRAINT "VariantMetric_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "Variant" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_VariantMetric" ("ageDays", "ageEstimated", "agingBucket", "available", "computedAt", "costCents", "isDead", "isLowStock", "isStockout", "locationId", "onHand", "retailCents", "sellThrough30", "sellThrough60", "sellThrough90", "sold28", "sold30", "sold60", "sold90", "soldDeadWindow", "stockCycleStart", "variantId", "weeksOfSupply") SELECT "ageDays", "ageEstimated", "agingBucket", "available", "computedAt", "costCents", "isDead", "isLowStock", "isStockout", "locationId", "onHand", "retailCents", "sellThrough30", "sellThrough60", "sellThrough90", "sold28", "sold30", "sold60", "sold90", "soldDeadWindow", "stockCycleStart", "variantId", "weeksOfSupply" FROM "VariantMetric";
DROP TABLE "VariantMetric";
ALTER TABLE "new_VariantMetric" RENAME TO "VariantMetric";
CREATE INDEX "VariantMetric_locationId_agingBucket_idx" ON "VariantMetric"("locationId", "agingBucket");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
