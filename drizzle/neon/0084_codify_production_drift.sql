-- Codifies schema that exists in production but was never captured as a
-- migration: the production database received it through direct DDL
-- (drizzle-kit push / manual ALTERs), so databases built from the migration
-- folder alone drifted from the serving schema and chain sync failed against
-- them. Applying this brings folder-built databases to production parity.
-- Every statement is guarded, so running it on a database that already
-- carries the change (the primary and all standbys) is a no-op.
--
-- 1. domain_verifications: the table, its owned id sequence, the primary
--    key, and the per-domain unique index.
-- 2. projects.persistentSandboxId: the persistent sandbox a project stays
--    bound to; the app reads and writes it.
-- 3. users.preferredLanguage: production carries varchar(16) while the
--    folder created varchar(20); shrink to production's width. The guard
--    only fires where the column still has the folder's width.
--
-- Deliberately NOT codified: production carries a second pair of foreign
-- keys on agent_vm_runs (agent_vm_runs_workspaceId_fkey /
-- agent_vm_runs_artifactFileId_fkey) that duplicate the ones migration
-- 0003 already creates under their Drizzle names. Re-adding them from a
-- migration would give folder-built databases redundant constraints; the
-- production duplicates are a wart to clean up separately, not drift to
-- replicate.
CREATE SEQUENCE IF NOT EXISTS "domain_verifications_id_seq" AS integer START WITH 1 INCREMENT BY 1;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "domain_verifications" (
	"id" integer NOT NULL DEFAULT nextval('domain_verifications_id_seq'),
	"domain" varchar(256) NOT NULL,
	"verificationToken" varchar(256) NOT NULL,
	"dnsRecordName" varchar(256) NOT NULL,
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"checkedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domain_verifications_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
ALTER SEQUENCE "domain_verifications_id_seq" OWNED BY "domain_verifications"."id";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "domain_verifications_domain_unique" ON "domain_verifications" ("domain");
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "persistentSandboxId" varchar(256);
--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public'
		  AND table_name = 'users'
		  AND column_name = 'preferredLanguage'
		  AND character_maximum_length = 20
	) THEN
		ALTER TABLE "users" ALTER COLUMN "preferredLanguage" TYPE varchar(16);
	END IF;
END
$$;
