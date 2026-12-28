-- The IANA timezone last seen from the user's browser (or named over
-- Telegram). Automation schedules are wall-clock in a timezone, so Telegram
-- runs reuse this saved zone instead of guessing one. NULL until a web chat
-- supplies it or the user names one.
ALTER TABLE "workspace_settings" ADD COLUMN IF NOT EXISTS "timezone" varchar(80);
