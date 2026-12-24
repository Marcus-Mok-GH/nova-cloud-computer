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
import { nextCronFireAfter } from "./cron";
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
};

let lastOpportunisticTickAtMs = 0;

/** The self-invocation target for the scheduler, or null when this process has no public base URL (tests, local dev). */
function schedulerTarget(): { tickUrl: string; runUrl: string; secret: string } | null {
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
  now: Date
): boolean {
  const next = nextCronFireAfter(cron, lastRunAt ?? createdAt);
  return next !== null && next.getTime() <= now.getTime();
}

/** Every enabled automation whose next fire is at or before `now`. */
export async function collectDueAutomations(now = new Date()): Promise<DueAutomation[]> {
  const db = await requireDb();
  const due: DueAutomation[] = [];

  const userRows = await db
    .select({
      id: userAutomations.id,
      scheduleCron: userAutomations.scheduleCron,
      lastRunAt: userAutomations.lastRunAt,
      createdAt: userAutomations.createdAt,
    })
    .from(userAutomations)
    .where(eq(userAutomations.enabled, true));
  for (const row of userRows) {
    if (isAutomationDue(row.scheduleCron, row.lastRunAt, row.createdAt, now)) {
      due.push({ kind: "user", id: row.id });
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
    if (isAutomationDue(WORKSPACE_DIGEST_CRON, row.lastRunAt, row.createdAt, now)) {
      due.push({ kind: "workspace", id: row.id });
    }
  }

  return due;
}

async function runDueAutomationInline(item: DueAutomation): Promise<void> {
  if (item.kind === "user") {
    const { runUserAutomationById } = await import("./userAutomations");
    await runUserAutomationById(item.id);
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
export async function dispatchDueAutomations(
  now = new Date()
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
    // the field name its route parses.
    const body = JSON.stringify(
      item.kind === "user"
        ? { userAutomationId: item.id }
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
  return postSignedSelfCall({ url: target.tickUrl, secret: target.secret, body: "{}" });
}

/**
 * Opportunistic tick for serverless deployments: every request is a chance to
 * notice due work, throttled so a busy stream does not scan the table
 * continuously. Fire-and-forget, so it never delays the request that triggered
 * it.
 */
export function kickSchedulerTick(): void {
  const target = schedulerTarget();
  if (!target) return;
  const now = Date.now();
  if (now - lastOpportunisticTickAtMs < SCHEDULER_TICK_THROTTLE_MS) return;
  lastOpportunisticTickAtMs = now;
  trackBackgroundWork(requestSchedulerTick().catch(() => {}));
}

/**
 * Starts the standalone scheduler loop. Returns a stop function. The timer is
 * unref'd so it never keeps a process alive on its own.
 */
export function startScheduler(
  intervalMs: number = SCHEDULER_TICK_INTERVAL_MS
): () => void {
  const timer = setInterval(() => {
    void (async () => {
      try {
        if (schedulerTarget()) {
          await requestSchedulerTick();
          return;
        }
        await dispatchDueAutomations();
      } catch (error) {
        console.error("[Scheduler] tick failed", error);
      }
    })();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}
