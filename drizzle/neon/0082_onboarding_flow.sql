-- First-run flow (OnboardingFlow) persistence: the flow used to be tracked
-- only by a per-browser localStorage flag, so a new device or browser offered
-- it again and there was no way to replay it. These columns record the flow's
-- completion on the account and keep the first job it captured, so
-- auth.onboarding can report `flowCompleted` / `firstJob` across devices and
-- Profile can replay the flow with its answers intact.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "onboardingFlowCompletedAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "onboardingFirstJob" text;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "onboardingFirstJobContext" text;
