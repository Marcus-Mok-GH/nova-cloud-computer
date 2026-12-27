/**
 * Neon Auth failover endpoints, read from the environment.
 *
 * Every standby database has its own Neon Auth instance (Neon Auth is not part
 * of logical replication - see `docs/database-failover.md`), so the proxy and
 * the JWT verifier need one base URL per standby, in the same order as the
 * database chain:
 *
 *   NEON_AUTH_BASE_URL          -> primary
 *   NEON_AUTH_BACKUP_BASE_URL   -> hop `backup`
 *   NEON_AUTH_BACKUP2_BASE_URL  -> hop `backup2`
 *   ...
 *   NEON_AUTH_BACKUP10_BASE_URL -> hop `backup10`
 *
 * This file is deliberately dependency-free: the Vercel API entry
 * (`api/[...path].ts`) imports it without pulling in the rest of `env.ts`.
 */

/** Highest numbered Neon Auth standby variable we read. */
export const MAX_NEON_AUTH_BACKUPS = 10;

/** Standby Neon Auth base URLs in failover order, trimmed, without a trailing slash. */
export function neonAuthBackupBaseUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const names = ["NEON_AUTH_BACKUP_BASE_URL"];
  for (let n = 2; n <= MAX_NEON_AUTH_BACKUPS; n += 1) {
    names.push(`NEON_AUTH_BACKUP${n}_BASE_URL`);
  }
  return names
    .map(name => env[name]?.trim().replace(/\/$/, "") ?? "")
    .filter(Boolean);
}
