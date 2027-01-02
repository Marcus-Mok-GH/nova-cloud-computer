import type { FailoverBackend } from "./failover";

/**
 * The database failover chain as the environment describes it.
 *
 * `DATABASE_URL` (or `DATABASE_URL_UNPOOLED`) is the primary. Each standby is
 * read from its own variable, in failover order:
 *
 *   BACKUP_DATABASE_URL     -> hop `backup`   (first standby)
 *   BACKUP2_DATABASE_URL    -> hop `backup2`
 *   ...
 *   BACKUP20_DATABASE_URL   -> hop `backup20`
 *
 * The hop name matches the number in the variable, so a Neon project
 * provisioned as `nova-backup-4` is `BACKUP4_DATABASE_URL` and shows up as
 * `backup4` in `/api/health` and the admin console. Missing variables simply
 * shorten the chain; the numbering does not need to be contiguous.
 *
 * Each standby also accepts a `<NAME>_UNPOOLED` variable (for example
 * `BACKUP3_DATABASE_URL_UNPOOLED`): DDL needs a direct session, while app
 * traffic prefers the managed pooler, exactly like `DATABASE_URL` vs
 * `DATABASE_URL_UNPOOLED` on the primary. The runtime migrator uses these
 * direct URLs to apply pending migrations to every configured hop (see
 * `server/migrate.ts`), serving hop first after the primary. Unreachable
 * targets are retried automatically, so a standby restored from an older
 * snapshot catches up instead of answering 42703 to current code.
 *
 * This module is import-light on purpose: it is used by the pool (`core.ts`)
 * and by the admin status view (`status.ts`), which must agree on what is
 * configured without opening a connection.
 */

/** Highest numbered standby variable we read (`BACKUP20_DATABASE_URL`). */
export const MAX_STANDBY_NUMBER = 20;

export type ChainHop = {
  backend: FailoverBackend;
  /** Pooled connection string, used by the app. */
  url: string;
  /** Direct connection string, used for DDL; falls back to `url`. */
  directUrl: string;
};

/** The name of the connection-string variable for standby `n` (1 = `backup`). */
export function standbyUrlEnvName(n: number): string {
  return n === 1 ? "BACKUP_DATABASE_URL" : `BACKUP${n}_DATABASE_URL`;
}

function readHop(
  backend: FailoverBackend,
  pooled: string | undefined,
  unpooled: string | undefined
): ChainHop | null {
  const url = pooled?.trim() || unpooled?.trim();
  if (!url) return null;
  return { backend, url, directUrl: unpooled?.trim() || url };
}

/** Standbys configured in `env`, in failover order. Never includes the primary. */
export function configuredStandbyUrls(
  env: NodeJS.ProcessEnv = process.env
): ChainHop[] {
  const hops: ChainHop[] = [];
  for (let n = 1; n <= MAX_STANDBY_NUMBER; n += 1) {
    const pooledName = standbyUrlEnvName(n);
    const backend = n === 1 ? "backup" : (`backup${n}` as FailoverBackend);
    const hop = readHop(backend, env[pooledName], env[`${pooledName}_UNPOOLED`]);
    if (hop) hops.push(hop);
  }
  return hops;
}

/** The whole chain, primary first, as configured in `env`. */
export function configuredChainUrls(env: NodeJS.ProcessEnv = process.env): ChainHop[] {
  const primary = readHop(
    "primary",
    env.DATABASE_URL,
    env.DATABASE_URL_UNPOOLED
  );
  return [...(primary ? [primary] : []), ...configuredStandbyUrls(env)];
}
