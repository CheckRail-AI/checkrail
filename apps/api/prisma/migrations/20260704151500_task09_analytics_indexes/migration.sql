-- Task 09: analytics query indexes on invocationEvent
CREATE INDEX "invocationEvent_organizationId_memberId_startedAt_idx" ON "invocationEvent"("organizationId", "memberId", "startedAt");
CREATE INDEX "invocationEvent_organizationId_toolName_startedAt_idx" ON "invocationEvent"("organizationId", "toolName", "startedAt");
