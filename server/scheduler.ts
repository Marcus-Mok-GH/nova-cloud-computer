/**
 * Nova's built-in automation scheduler.
 *
 * Automations used to be registered with an external cron service (Manus
 * Forge) through `BUILT_IN_FORGE_API_URL` / `BUILT_IN_FORGE_API_KEY`. That
 * coupled the scheduler to a hosting platform Nova does not run on, so the
 * schedule now lives entirely in Nova's own database:
 *
 *  - `user_automations` already stores `scheduleCron`, `enabled`, `lastRunAt`
 *    and `createdAt`, which is everything needed to decide when a row is due.
 *  - The workspace digest (`automations`) uses the fixed WORKSPACE_DIGEST_CRON.
 *  - A tick scans the enabled rows, and each due run is handed to a fresh
 *    invocation through the same HMAC-signed self-call scheme as
 *    /api/agent/continue, so a run gets its own serverless budget.
 *
 * No external scheduler and no extra environment variable is required. The
 * tick is triggered three ways: a timer in the standalone server, an
 * opportunistic kick on incoming requests (throttled), and - optionally - a
 * platform cron hitting the same signed endpoint.
 */
import { eq } from "drizzle-orm";
import { automations, userAutomations } from "../drizzle/schema";
import { requireDb } from "./db/core";
import { ENV } from "./_core/env";
import { nextCronFireAfter, nextCronFireAfterInTimezone } from "./cron";
import { isWallClockSchedule } from "@shared/automationSchedule";
import { isValidTimezone } from "@shared/cronSchedule";
import { postSignedSelfCall } from "./selfCall";
import { trackBackgroundWork } from "./backgroundWork";
import { WORKSPACE_DIGEST_CRON } from "./automations";

/** How often the standalone server wakes the scheduler. */
export const SCHEDULER_TICK_INTERVAL_MS = 30_000;
/** Minimum gap between two opportunistic ticks, so a busy request stream cannot scan the table continuously. */
export const SCHEDULER_TICK_THROTTLE_MS = 30_000;

export type DueAutomation = {
  kind: "user" | "workspace";
  id: number;
  /**
   * The occurrence the scan found due (user rows only), carried into the
   * run so the runner can re-prove the row still owes exactly this fire
   * under its current schedule before executing.
   */
  nextFireAt?: Date;
};

let lastOpportunisticTickAtMs = 0;

/**
 * In-flight scheduler work (inline runs, dispatches, self-call ticks) so a
 * graceful shutdown can wait for it instead of closing the database pool
 * underneath a running automation.
 */
const inFlightWork = new Set<Promise<unknown>>();

/** Registers a scheduler promise with the in-flight set; returns the same promise. */
export function trackSchedulerWork<T>(work: Promise<T>): Promise<T> {
  const tracked = work.finally(() => inFlightWork.delete(tracked));
  inFlightWork.add(tracked);
  return tracked;
}

/** Resolves once every tracked scheduler promise has settled. */
export async function drainSchedulerWork(): Promise<void> {
  while (inFlightWork.size > 0) {
    await Promise.allSettled(Array.from(inFlightWork));
  }
}

/** The self-invocation target for the scheduler, or null when this process has no public base URL (tests, local dev). */
function schedulerTarget(): {
  tickUrl: string;
  runUrl: string;
  secret: string;
} | null {
  const secret = ENV.agentContinueSecret;
  const baseUrl = ENV.publicBaseUrl;
  if (!secret || !baseUrl) return null;
  const normalized = baseUrl.replace(/\/+$/, "");
  return {
    tickUrl: `${normalized}/api/agent/schedule/tick`,
    runUrl: `${normalized}/api/agent/schedule/run`,
    secret,
  };
}

/** True when `cron` is due for a row whose schedule reference is `lastRunAt ?? createdAt`. */
export function isAutomationDue(
  cron: string,
  lastRunAt: Date | null,
  createdAt: Date,
  now: Date,
  timezone?: string
): boolean {
  const reference = lastRunAt ?? createdAt;
  const next =
    timezone && isValidTimezone(timezone)
      ? nextCronFireAfterInTimezone(cron, reference, timezone)
      : nextCronFireAfter(cron, reference);
  return next !== null && next.getTime() <= now.getTime();
}

/**
 * The next fire of a user automation, honoring its schedule semantics:
 * rows stamped wall-clock read their cron in `scheduleTimezone` (falling
 * back to UTC for an unusable zone, so a damaged label can never strand a
 * live schedule), and legacy rows keep their UTC reading.
 */
export function nextUserAutomationFireAfter(
  row: {
    scheduleCron: string;
    scheduleTimezone?: string | null;
    definition?: unknown;
  },
  after: Date
): Date | null {
  const timezone = row.scheduleTimezone ?? "UTC";
  if (isWallClockSchedule(row.definition) && isValidTimezone(timezone)) {
    return nextCronFireAfterInTimezone(row.scheduleCron, after, timezone);
  }
  return nextCronFireAfter(row.scheduleCron, after);
}

/** Every enabled automation whose next fire is at or before `now`. */
export async function collectDueAutomations(
  now = new Date()
): Promise<DueAutomation[]> {
  const db = await requireDb();
  const due: DueAutomation[] = [];

  const userRows = await db
    .select({
      id: userAutomations.id,
      scheduleCron: userAutomations.scheduleCron,
      scheduleTimezone: userAutomations.scheduleTimezone,
      definition: userAutomations.definition,
      lastRunAt: userAutomations.lastRunAt,
      createdAt: userAutomations.createdAt,
    })
    .from(userAutomations)
    .where(eq(userAutomations.enabled, true));
  for (const row of userRows) {
    const next = nextUserAutomationFireAfter(
      row,
      row.lastRunAt ?? row.createdAt
    );
    if (next !== null && next.getTime() <= now.getTime()) {
      due.push({ kind: "user", id: row.id, nextFireAt: next });
    }
  }

  const workspaceRows = await db
    .select({
      id: automations.id,
      lastRunAt: automations.lastRunAt,
      createdAt: automations.createdAt,
    })
    .from(automations)
    .where(eq(automations.enabled, true));
  for (const row of workspaceRows) {
    if (
      isAutomationDue(WORKSPACE_DIGEST_CRON, row.lastRunAt, row.createdAt, now)
    ) {
      due.push({ kind: "workspace", id: row.id });
    }
  }

  return due;
}

async function runDueAutomationInline(item: DueAutomation): Promise<void> {
  if (item.kind === "user") {
    const { runUserAutomationById } = await import("./userAutomations");
    await runUserAutomationById(item.id, new Date(), {
      expectedNextFireAt: item.nextFireAt,
    });
    return;
  }
  const { runAutomationById } = await import("./automations");
  await runAutomationById(item.id);
}

/**
 * Scans for due automations and hands each one to a fresh invocation. When
 * this process has no self-invocation target it runs them inline instead, so
 * local development and tests still execute schedules.
 */
export function dispatchDueAutomations(
  now = new Date()
): Promise<{ due: number; dispatched: number }> {
  // Self-track so every caller (interval, kick, the signed tick route)
  // registers its runs with drainSchedulerWork without extra bookkeeping.
  return trackSchedulerWork(dispatchDue(now));
}

async function dispatchDue(
  now: Date
): Promise<{ due: number; dispatched: number }> {
  const due = await collectDueAutomations(now);
  const target = schedulerTarget();
  if (!target) {
    for (const item of due) {
      await runDueAutomationInline(item).catch(error =>
        console.error("[Scheduler] inline run failed", error)
      );
    }
    return { due: due.length, dispatched: due.length };
  }
  let dispatched = 0;
  for (const item of due) {
    // The run endpoint addresses the row by its own id, so the payload uses
    // the field name its route parses. User rows also carry the occurrence
    // the scan found due, so a schedule edited between scan and self-call
    // is re-proved at run time instead of firing under the new schedule at
    // the old schedule's moment.
    const body = JSON.stringify(
      item.kind === "user"
        ? {
            userAutomationId: item.id,
            nextFireAt: item.nextFireAt?.toISOString(),
          }
        : { automationId: item.id }
    );
    const accepted = await postSignedSelfCall({
      url: target.runUrl,
      secret: target.secret,
      body,
    });
    if (accepted) dispatched += 1;
  }
  return { due: due.length, dispatched };
}

/** Fires the tick through a fresh invocation. Returns false when no self-invocation target is configured. */
export async function requestSchedulerTick(): Promise<boolean> {
  const target = schedulerTarget();
  if (!target) return false;
  return postSignedSelfCall({
    url: target.tickUrl,
    secret: target.secret,
    body: "{}",
  });
}

/**
 * Opportunistic tick for serverless deployments: every request is a chance to
 * notice due work, throttled so a busy stream does not scan the table
 * continuously. Fire-and-forget, so it never delays the request that triggered
 * it.
 */
export function kickSchedulerTick(): void {
  const now = Date.now();
  if (now - lastOpportunisticTickAtMs < SCHEDULER_TICK_THROTTLE_MS) return;
  lastOpportunisticTickAtMs = now;
  const target = schedulerTarget();
  // Without a self-invocation target (a deployment with no public base URL)
  // a serverless instance would otherwise silently do nothing and enabled
  // rows would never run - scan and run inline instead, in the background of
  // the request that kicked us.
  const work: Promise<unknown> = target
    ? requestSchedulerTick().catch(() => {})
    : dispatchDueAutomations().catch(error =>
        console.error("[Scheduler] inline tick failed", error)
      );
  trackBackgroundWork(trackSchedulerWork(work));
}

/**
 * Starts the standalone scheduler loop. Returns a stop function. The timer is
 * unref'd so it never keeps a process alive on its own.
 */
export function startScheduler(
  intervalMs: number = SCHEDULER_TICK_INTERVAL_MS
): () => void {
  const timer = setInterval(() => {
    void trackSchedulerWork(
      (async () => {
        try {
          if (schedulerTarget()) {
            await requestSchedulerTick();
            return;
          }
          await dispatchDueAutomations();
        } catch (error) {
          console.error("[Scheduler] tick failed", error);
        }
      })()
    );
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}
