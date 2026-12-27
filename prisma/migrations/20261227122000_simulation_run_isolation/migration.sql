ALTER TABLE "User"
ADD COLUMN "simulationRunId" UUID;

ALTER TABLE "MenuItem"
ADD COLUMN "simulationRunId" UUID;

ALTER TABLE "Order"
ADD COLUMN "simulationRunId" UUID;

ALTER TABLE "WebhookEvent"
ADD COLUMN "simulationRunId" UUID;

ALTER TABLE "OutboxEvent"
ADD COLUMN "simulationRunId" UUID;

CREATE INDEX "User_simulationRunId_idx"
ON "User"("simulationRunId");

CREATE INDEX "MenuItem_simulationRunId_idx"
ON "MenuItem"("simulationRunId");

CREATE INDEX "Order_simulationRunId_status_idx"
ON "Order"("simulationRunId", "status");

CREATE INDEX "WebhookEvent_simulationRunId_idx"
ON "WebhookEvent"("simulationRunId");

CREATE INDEX "OutboxEvent_simulationRunId_publishedAt_id_idx"
ON "OutboxEvent"("simulationRunId", "publishedAt", "id");
