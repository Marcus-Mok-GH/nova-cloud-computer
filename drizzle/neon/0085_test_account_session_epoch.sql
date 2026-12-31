-- The built-in test account signs in with a rotating first-party session
-- epoch: every sign-in bumps the epoch, and older session tokens carry a
-- stale epoch and are rejected, so only one device holds the account at a
-- time. NULL for regular accounts, which never rotate a session epoch.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "sessionEpoch" integer;
