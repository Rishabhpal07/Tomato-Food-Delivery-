-- Prevent concurrent transactions from accepting multiple offers for one order.
CREATE UNIQUE INDEX "DispatchOffer_one_accepted_per_order_key"
ON "DispatchOffer" ("orderId")
WHERE "status" = 'ACCEPTED';
