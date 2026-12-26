-- The interface language the user last chose in Settings, as a Nova language
-- id (e.g. "fr"). The agent replies in it, ahead of the language derived from
-- the onboarding country. NULL means the user never picked one.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "preferredLanguage" varchar(20);
