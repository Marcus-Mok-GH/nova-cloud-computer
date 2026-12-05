CREATE TABLE IF NOT EXISTS "usage_boosts" (
  "id" serial PRIMARY KEY NOT NULL,
  "ownerId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "providerPaymentId" varchar(120) NOT NULL,
  "productId" varchar(40) NOT NULL,
  "priceCents" integer NOT NULL,
  "currency" varchar(8) NOT NULL,
  "multiplierThousandths" integer NOT NULL,
  "expiresAt" timestamp with time zone NOT NULL,
  "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
  "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "usage_boosts_payment_unique" ON "usage_boosts" ("providerPaymentId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "usage_boosts_owner_idx" ON "usage_boosts" ("ownerId", "createdAt");