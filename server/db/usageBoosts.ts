import { and, desc, eq, gt, sql } from "drizzle-orm";
import { usageBoosts } from "../../drizzle/schema";
import { USAGE_BOOST_DURATION_DAYS } from "@shared/usageBoosts";
import { requireDb } from "./core";

export type UsageBoostGrant = {
  ownerId: number;
  providerPaymentId: string;
  productId: string;
  priceCents: number;
  currency: string;
  multiplier: number;
};

/**
 * Records a successful boost payment and grants the boost.
 *
 * Returns `granted: false` when this payment id was already recorded - the
 * normal outcome for a redelivered webhook. `expiresAt` is set to now + the
 * boost duration, extended when a boost is already active (stacks by extending
 * the window rather than multiplying).
 */
export async function grantUsageBoost({
  ownerId,
  providerPaymentId,
  productId,
  priceCents,
  currency,
  multiplier,
}: UsageBoostGrant): Promise<{ granted: boolean; expiresAt: Date }> {
  const db = await requireDb();
  const now = new Date();
  // If a boost is already active, extend from its expiry; otherwise from now.
  const [active] = await db
    .select({ expiresAt: usageBoosts.expiresAt, multiplier: usageBoosts.multiplier })
    .from(usageBoosts)
    .where(and(eq(usageBoosts.ownerId, ownerId), gt(usageBoosts.expiresAt, now)))
    .orderBy(desc(usageBoosts.expiresAt))
    .limit(1);
  const base = active && active.expiresAt.getTime() > now.getTime() ? active.expiresAt : now;
  const expiresAt = new Date(base.getTime() + USAGE_BOOST_DURATION_DAYS * 24 * 60 * 60 * 1000);
  const inserted = await db
    .insert(usageBoosts)
    .values({
      ownerId,
      providerPaymentId,
      productId,
      priceCents,
      currency,
      multiplier: Math.round(multiplier * 1000),
      expiresAt,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: usageBoosts.providerPaymentId })
    .returning({ id: usageBoosts.id, expiresAt: usageBoosts.expiresAt });
  if (inserted.length === 0) {
    // Replay: return the existing row's expiry.
    const [existing] = await db
      .select({ expiresAt: usageBoosts.expiresAt })
      .from(usageBoosts)
      .where(eq(usageBoosts.providerPaymentId, providerPaymentId))
      .limit(1);
    return { granted: false, expiresAt: existing?.expiresAt ?? expiresAt };
  }
  return { granted: true, expiresAt: inserted[0].expiresAt };
}

/**
 * The highest multiplier among the account's boosts that are still active,
 * or null when none are. Expired boosts are ignored.
 */
export async function getActiveBoostMultiplierForUser(ownerId: number): Promise<number | null> {
  const db = await requireDb();
  const now = new Date();
  const rows = await db
    .select({ multiplierThousandths: usageBoosts.multiplier })
    .from(usageBoosts)
    .where(and(eq(usageBoosts.ownerId, ownerId), gt(usageBoosts.expiresAt, now)));
  if (rows.length === 0) return null;
  const max = Math.max(...rows.map(r => Number(r.multiplierThousandths)));
  return max / 1000;
}

/** The instant the account's currently-active boost (if any) expires. */
export async function getActiveBoostExpiryForUser(ownerId: number): Promise<Date | null> {
  const db = await requireDb();
  const now = new Date();
  const [row] = await db
    .select({ expiresAt: usageBoosts.expiresAt })
    .from(usageBoosts)
    .where(and(eq(usageBoosts.ownerId, ownerId), gt(usageBoosts.expiresAt, now)))
    .orderBy(desc(usageBoosts.expiresAt))
    .limit(1);
  return row?.expiresAt ?? null;
}