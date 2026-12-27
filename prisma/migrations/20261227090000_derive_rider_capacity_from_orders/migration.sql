DROP INDEX "Rider_isAvailable_lastSeenAt_activeAssignments_idx";

ALTER TABLE "Rider"
DROP CONSTRAINT "Rider_capacity_assignments_check";

ALTER TABLE "Rider"
DROP COLUMN "activeAssignments";

ALTER TABLE "Rider"
ADD CONSTRAINT "Rider_capacity_positive_check"
CHECK ("capacity" > 0);

CREATE INDEX "Rider_isAvailable_lastSeenAt_idx"
ON "Rider"("isAvailable", "lastSeenAt");
