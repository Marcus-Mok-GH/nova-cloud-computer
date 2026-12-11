CREATE TABLE IF NOT EXISTS "referrals" (
  "id" serial PRIMARY KEY NOT NULL,
  "referrerId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "refereeId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "refereeBonusUnits" integer NOT NULL,
  "referrerBonusUnits" integer NOT NULL,
  "createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "referrals_referee_unique" ON "referrals" ("refereeId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "referrals_referrer_idx" ON "referrals" ("referrerId", "createdAt");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "referral_bonuses" (
  "id" serial PRIMARY KEY NOT NULL,
  "ownerId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "referralId" integer NOT NULL REFERENCES "referrals"("id") ON DELETE CASCADE,
  "units" integer NOT NULL,
  "usedUnits" integer NOT NULL DEFAULT 0,
  "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
  "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "referral_bonuses_referral_owner_unique" ON "referral_bonuses" ("referralId", "ownerId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "referral_bonuses_owner_idx" ON "referral_bonuses" ("ownerId", "id");
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "signupIp" varchar(45);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "users_signup_ip_idx" ON "users" ("signupIp");
