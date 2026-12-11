import { desc, eq, sql } from "drizzle-orm";
import { referralBonuses, referrals, users } from "../../drizzle/schema";
import { MAX_REFERRALS_PER_ACCOUNT } from "@shared/referral";
import { isMissingRelation, isUniqueViolation } from "./pgErrors";
import { requireDb } from "./core";

/**
 * Referral events and their one-time usage bonuses.
 *
 * A referral is a NEW account signing up through someone's link: it mints a
 * one-time usage bonus for BOTH parties (0.5x of each one's daily usage
 * limit, per `shared/referral.ts`), stackable across events and consumed
 * BEFORE the daily and paid allowances - the pool is drained oldest-first
 * and, once exhausted, is never replenished.
 *
 * The reads and the per-request claim/settle FAIL SOFT: when the database is
 * unreachable or the ledger's migration has not run yet, a read returns an
 * empty pool and a claim reports "no bonus", so the caller falls back to the
 * daily allowance exactly as it did before the feature existed. The WRITE
 * path (`recordReferralEvent`) is the opposite - a referral grant is durable
 * money, so it runs in one transaction and only a replayed claim converges
 * to a friendly result; anything else surfaces to the caller.
 */

export type ReferralBonusPool = {
  totalUnits: number;
  usedUnits: number;
  remainingUnits: number;
};

export const EMPTY_REFERRAL_BONUS_POOL: ReferralBonusPool = { totalUnits: 0, usedUnits: 0, remainingUnits: 0 };

/**
 * The account's referral bonus pool: every granted unit, the units already
 * consumed out of it, and what is left to spend. Empty when the account has
 * no bonuses, the database is unreachable, or the ledger is not live yet.
 */
export async function getReferralBonusPoolForUser(ownerId: number): Promise<ReferralBonusPool> {
  try {
    const db = await requireDb();
    const rows = await db
      .select({ units: referralBonuses.units, usedUnits: referralBonuses.usedUnits })
      .from(referralBonuses)
      .where(eq(referralBonuses.ownerId, ownerId));
    return rows.reduce(
      (pool, row) => ({
        totalUnits: pool.totalUnits + row.units,
        usedUnits: pool.usedUnits + row.usedUnits,
        remainingUnits: pool.remainingUnits + Math.max(0, row.units - row.usedUnits),
      }),
      { ...EMPTY_REFERRAL_BONUS_POOL }
    );
  } catch (error) {
    if (isMissingRelation(error)) return { ...EMPTY_REFERRAL_BONUS_POOL };
    // An unreachable database degrades the same way: no bonus, caller uses
    // the daily allowance.
    return { ...EMPTY_REFERRAL_BONUS_POOL };
  }
}

/**
 * Atomically reserves ONE bonus unit for a request (the gateway's preflight
 * reservation), drained from the oldest not-yet-exhausted row. Returns
 * false when the pool is empty or the database is unavailable - the request
 * then funds from the daily allowance exactly as before the feature existed.
 */
export async function claimReferralBonusUnitForUser(ownerId: number): Promise<boolean> {
  try {
    const db = await requireDb();
    const result = await db.execute(sql`
      WITH oldest AS (
        SELECT "id"
        FROM "referral_bonuses"
        WHERE "ownerId" = ${ownerId} AND "usedUnits" < "units"
        ORDER BY "id" ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "referral_bonuses"
      SET "usedUnits" = "referral_bonuses"."usedUnits" + 1,
          "updatedAt" = now()
      WHERE "id" = (SELECT "id" FROM oldest) AND "usedUnits" < "units"
      RETURNING "id"
    `) as unknown as { rows?: unknown[] } | unknown[];
    const rows = Array.isArray(result) ? result : result.rows ?? [];
    return rows.length > 0;
  } catch (error) {
    if (isMissingRelation(error)) return false;
    return false;
  }
}

/**
 * Settles up to `units` bonus units, drained oldest-first across the pool.
 * Returns how many were absorbed; whatever is left is the caller's to settle
 * against the daily allowance (the overflow case of a nearly-depleted stack).
 * Returns 0 when the pool is empty or the database is unavailable.
 */
export async function settleReferralBonusForUser(ownerId: number, units: number): Promise<number> {
  if (units <= 0) return 0;
  try {
    const db = await requireDb();
    let absorbed = 0;
    await db.transaction(async tx => {
      // Lock the owner's live bonus rows first, then compute the absorption
      // from the locked balances in JavaScript: PostgreSQL refuses FOR UPDATE
      // on a SELECT that carries a window function (SUM(...) OVER ...), so
      // the lock and the drain math must live in separate statements.
      const locked = await tx.execute(sql`
        SELECT "id", "units", "usedUnits"
        FROM "referral_bonuses"
        WHERE "ownerId" = ${ownerId} AND "usedUnits" < "units"
        ORDER BY "id" ASC
        FOR UPDATE
      `) as unknown as
        | Array<{ id: number | string; units: number | string; usedUnits: number | string }>
        | { rows?: Array<{ id: number | string; units: number | string; usedUnits: number | string }> };
      const rows = Array.isArray(locked) ? locked : locked.rows ?? [];
      let remaining = units;
      const perRow: Array<{ id: number; absorb: number }> = [];
      for (const row of rows) {
        if (remaining <= 0) break;
        const free = Number(row.units) - Number(row.usedUnits);
        if (free <= 0) continue;
        const take = Math.min(remaining, free);
        perRow.push({ id: Number(row.id), absorb: take });
        remaining -= take;
      }
      for (const { id, absorb } of perRow) {
        // The row is locked FOR UPDATE in this transaction, so the guard
        // only matters against a commit that lands between lock and update -
        // which cannot happen while the lock is held.
        await tx.execute(sql`
          UPDATE "referral_bonuses"
          SET "usedUnits" = "referral_bonuses"."usedUnits" + ${absorb},
              "updatedAt" = now()
          WHERE "id" = ${id}
        `);
      }
      absorbed = perRow.reduce((sum, entry) => sum + entry.absorb, 0);
    });
    return absorbed;
  } catch (error) {
    if (isMissingRelation(error)) return 0;
    return 0;
  }
}

/** How many successful referrals this account has made so far. */
export async function countReferralsForReferrer(referrerId: number): Promise<number> {
  try {
    const db = await requireDb();
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(referrals)
      .where(eq(referrals.referrerId, referrerId));
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** Whether this account has ever been referred (the claim is one-per-account). */
export async function hasReferralForReferee(refereeId: number): Promise<boolean> {
  try {
    const db = await requireDb();
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(referrals)
      .where(eq(referrals.refereeId, refereeId));
    return Number(row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

export type ReferralRecordResult =
  | { ok: true; referralId: number }
  | { ok: false; reason: "already_referred" | "referrer_full" };

/**
 * Records a referral event and mints both one-time bonus rows in one
 * transaction. The referee's uniqueness and the referrer's slot cap are
 * enforced HERE so a replayed or racing claim converges instead of
 * double-granting: a transaction-level advisory lock serializes claims on
 * the same referrer (an empty referrals table holds no rows to lock), the
 * unique index keeps an account referred exactly once, and the count guard
 * keeps each referrer under the slot cap.
 */
export async function recordReferralEvent({
  referrerId,
  refereeId,
  refereeBonusUnits,
  referrerBonusUnits,
}: {
  referrerId: number;
  refereeId: number;
  refereeBonusUnits: number;
  referrerBonusUnits: number;
}): Promise<ReferralRecordResult> {
  const db = await requireDb();
  let outcome: ReferralRecordResult = { ok: false, reason: "referrer_full" };
  try {
    await db.transaction(async tx => {
      // Serialize claims on this referrer; the lock is released at commit.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${referrerId}::bigint)`);
      // The node-postgres backend returns a QueryResult (rows in `.rows`),
      // not an iterable row array - normalize before reading the count, like
      // the insert below.
      const countResult = await tx.execute(
        sql`SELECT count(*) AS n FROM "referrals" WHERE "referrerId" = ${referrerId}`
      ) as unknown as Array<{ n: number | string }> | { rows?: Array<{ n: number | string }> };
      const countRows = Array.isArray(countResult) ? countResult : countResult.rows ?? [];
      if (Number(countRows[0]?.n ?? 0) >= MAX_REFERRALS_PER_ACCOUNT) {
        outcome = { ok: false, reason: "referrer_full" };
        return;
      }
      const inserted = (await tx.execute(
        sql`
          INSERT INTO "referrals" ("referrerId", "refereeId", "refereeBonusUnits", "referrerBonusUnits", "createdAt")
          VALUES (${referrerId}, ${refereeId}, ${refereeBonusUnits}, ${referrerBonusUnits}, now())
          RETURNING "id"
        `
      )) as unknown as { rows?: Array<{ id: number }> } | Array<{ id: number }>;
      const rows = Array.isArray(inserted) ? inserted : inserted.rows ?? [];
      const referralId = rows[0]?.id;
      if (referralId === undefined) return; // keeps the default refusal
      await tx.execute(
        sql`
          INSERT INTO "referral_bonuses" ("ownerId", "referralId", "units", "usedUnits", "createdAt", "updatedAt")
          VALUES
            (${refereeId}, ${referralId}, ${refereeBonusUnits}, 0, now(), now()),
            (${referrerId}, ${referralId}, ${referrerBonusUnits}, 0, now(), now())
        `
      );
      outcome = { ok: true, referralId };
    });
  } catch (error) {
    // A replayed claim (this account was already referred) trips the unique
    // index on refereeId: the transaction aborts and we report the friendly
    // result instead of a 500.
    if (isUniqueViolation(error)) return { ok: false, reason: "already_referred" };
    throw error;
  }
  return outcome;
}

/**
 * The account's referral summary for the referral page: slots used, the
 * referred accounts, and the bonus pool. Empty when the database is
 * unreachable or the ledger is not live.
 */
export type ReferralSummary = {
  slotsUsed: number;
  slotsTotal: number;
  wasReferred: boolean;
  /** `refereeId` can dangle: the event row outlives a deleted referee (SET
   *  NULL) so the one-claim marker stays - such a row has no email. */
  referred: Array<{ refereeId: number | null; email: string; createdAt: string }>;
  bonus: ReferralBonusPool;
};

export async function getReferralSummaryForUser(ownerId: number, slotsTotal: number): Promise<ReferralSummary> {
  const empty: ReferralSummary = {
    slotsUsed: 0,
    slotsTotal,
    wasReferred: false,
    referred: [],
    bonus: { ...EMPTY_REFERRAL_BONUS_POOL },
  };
  try {
    const db = await requireDb();
    const referralsRows = await db
      .select({
        refereeId: referrals.refereeId,
        email: users.email,
        createdAt: referrals.createdAt,
      })
      .from(referrals)
      .leftJoin(users, eq(users.id, referrals.refereeId))
      .where(eq(referrals.referrerId, ownerId))
      .orderBy(desc(referrals.createdAt));
    const referred = referralsRows.map(row => ({
      refereeId: row.refereeId,
      email: row.email ?? "",
      createdAt: row.createdAt ? row.createdAt.toISOString() : new Date(0).toISOString(),
    }));
    const [wasReferredRow] = await db
      .select({ n: sql<number>`count(*)` })
      .from(referrals)
      .where(eq(referrals.refereeId, ownerId));
    const bonus = await getReferralBonusPoolForUser(ownerId);
    return {
      slotsUsed: referred.length,
      slotsTotal,
      wasReferred: Number(wasReferredRow?.n ?? 0) > 0,
      referred,
      bonus,
    };
  } catch (error) {
    if (isMissingRelation(error)) return empty;
    return empty;
  }
}

/**
 * How many accounts (this one included) were created from the same client IP
 * since the given instant - the dummy-account burst signal. Zero when the
 * account has no recorded IP or the database is unavailable.
 */
export async function countFreshSignupsForIp(ownerId: number, since: Date): Promise<number> {
  try {
    const db = await requireDb();
    const [owner] = await db
      .select({ signupIp: users.signupIp })
      .from(users)
      .where(eq(users.id, ownerId));
    if (!owner?.signupIp) return 0;
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(users)
      .where(sql`${users.signupIp} = ${owner.signupIp} AND ${users.createdAt} >= ${since}`);
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** The client IP recorded when this account's row was created, or null. */
export async function getSignupIpForUser(ownerId: number): Promise<string | null> {
  try {
    const db = await requireDb();
    const [owner] = await db
      .select({ signupIp: users.signupIp })
      .from(users)
      .where(eq(users.id, ownerId));
    return owner?.signupIp ?? null;
  } catch {
    return null;
  }
}
