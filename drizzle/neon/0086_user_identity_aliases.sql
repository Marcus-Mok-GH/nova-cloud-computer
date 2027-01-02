-- Preserve merged authentication subjects without recreating duplicate users.
CREATE TABLE IF NOT EXISTS "user_identity_aliases" (
  "openId" varchar(64) PRIMARY KEY,
  "userId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "createdAt" timestamp with time zone NOT NULL DEFAULT now()
);
