ALTER TABLE "nova_api_error_logs" ADD COLUMN IF NOT EXISTS "readAt" timestamp with time zone;
