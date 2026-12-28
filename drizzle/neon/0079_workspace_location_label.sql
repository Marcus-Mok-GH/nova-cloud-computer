-- The coarse location label the user explicitly shared in Settings (e.g.
-- "Lisbon, Portugal"), shown to the agent's system prompt for local context
-- alongside the current date/time. NULL unless the user opts in; raw GPS
-- coordinates are never stored - only the city-level label they confirm.
-- Clearing the setting removes the label.
ALTER TABLE "workspace_settings" ADD COLUMN IF NOT EXISTS "locationLabel" varchar(120);
