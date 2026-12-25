ALTER TABLE "users" ADD COLUMN "githubAccountId" TEXT;
CREATE UNIQUE INDEX "users_githubAccountId_key" ON "users"("githubAccountId");

-- Stop any web-only assessment graph left in flight by the previous worker.
-- Completed historical outcomes are retained for audit.
UPDATE "tasks"
SET "status" = 'CANCELLED', "completedAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" IN ('NOT_STARTED', 'INITIATED') AND "runnerClassName" IN (
  'ScientistOnboardingRunner', 'RandomizePromptRunner', 'WorthAssessmentRunner',
  'PromptInjectionRunner', 'MedianRunner', 'WorthThresholdCheckRunner'
);
