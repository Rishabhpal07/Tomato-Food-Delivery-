/*
  Warnings:

*/
-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "deliveryAddress" TEXT,
ADD COLUMN     "deliveryLatitude" DECIMAL(9,6),
ADD COLUMN     "deliveryLongitude" DECIMAL(9,6),
ALTER COLUMN "currency" SET DEFAULT 'INR';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "menuItemId" INTEGER;

-- CreateTable
CREATE TABLE "MenuItem" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "price" DECIMAL(10,2) NOT NULL,
    "isAvailable" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MenuItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderStatusHistory" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "fromStatus" "OrderStatus",
    "toStatus" "OrderStatus" NOT NULL,
    "changedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedBy" INTEGER,

    CONSTRAINT "OrderStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MenuItem_restaurantId_isAvailable_idx" ON "MenuItem"("restaurantId", "isAvailable");

-- CreateIndex
CREATE INDEX "MenuItem_restaurantId_name_idx" ON "MenuItem"("restaurantId", "name");

-- CreateIndex
CREATE INDEX "OrderStatusHistory_orderId_changedAt_idx" ON "OrderStatusHistory"("orderId", "changedAt");

-- CreateIndex
CREATE INDEX "OrderStatusHistory_changedBy_changedAt_idx" ON "OrderStatusHistory"("changedBy", "changedAt");

-- CreateIndex
CREATE INDEX "OrderItem_menuItemId_idx" ON "OrderItem"("menuItemId");

-- AddForeignKey
ALTER TABLE "MenuItem" ADD CONSTRAINT "MenuItem_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_menuItemId_fkey" FOREIGN KEY ("menuItemId") REFERENCES "MenuItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderStatusHistory" ADD CONSTRAINT "OrderStatusHistory_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderStatusHistory" ADD CONSTRAINT "OrderStatusHistory_changedBy_fkey" FOREIGN KEY ("changedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Keep rider assignment counters within their configured capacity.
ALTER TABLE "Rider"
ADD CONSTRAINT "Rider_capacity_assignments_check"
CHECK ("capacity" > 0 AND "activeAssignments" >= 0 AND "activeAssignments" <= "capacity");

-- A dispatch cycle offers an order to one rider at a time; serialize that
-- invariant in the database even when dispatch workers race.
CREATE UNIQUE INDEX "DispatchOffer_one_pending_per_order_key"
ON "DispatchOffer" ("orderId")
WHERE "status" = 'PENDING';

-- Keep expired pending offers cheap to find and reclaim.
CREATE INDEX "DispatchOffer_pending_expiration_idx"
ON "DispatchOffer" ("expiresAt", "orderId")
WHERE "status" = 'PENDING';

-- Support efficient polling for unpublished transactional outbox events.
CREATE INDEX "OutboxEvent_unpublished_createdAt_idx"
ON "OutboxEvent" ("createdAt", "id")
WHERE "publishedAt" IS NULL;
