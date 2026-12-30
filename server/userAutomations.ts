import { asc, and, eq, isNull, sql } from "drizzle-orm";
import { createWorkspaceFileForUser, createChatForUser, getChatForUser, getOrCreateWorkspace, getOrCreateWorkspaceRecord } from "./db";
import { requireDb } from "./db/core";
import { executeWebAgentRun } from "./agentRuns";
import { buildAutonomousMissionPrompt } from "./autonomousMission";
import { userAutomations, type UserAutomation } from "../drizzle/schema";
import {
  WALL_CLOCK_SCHEDULE_SEMANTICS,
  isWallClockSchedule,
} from "@shared/automationSchedule";

async function getDb() {
  try {
    return await requireDb();
  } catch {
    throw new Error("Nova can't reach your workspace data right now. Please try again shortly.");
  }
}

export const USER_AUTOMATION_CRONS = { hourly: "0 0 * * * *", daily: "0 0 9 * * *", weekdays: "0 0 9 * * 1-5", weekly: "0 0 9 * * 1" } as const;
export type UserAutomationFrequency = keyof typeof USER_AUTOMATION_CRONS | "custom";

export function safeAutomation(row: UserAutomation) {
  return { id: row.id, name: row.name, instructions: row.instructions, frequency: row.frequency, scheduleCron: row.scheduleCron, scheduleTimezone: row.scheduleTimezone, executionPrompt: row.executionPrompt, args: row.args, definition: row.definition, enabled: row.enabled, scheduleActive: row.enabled, lastRunAt: row.lastRunAt, lastError: row.lastError, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

export async function listUserAutomations(ownerId: number) { const database = await getDb(); const workspace = await getOrCreateWorkspaceRecord(ownerId); const rows = await database.select().from(userAutomations).where(and(eq(userAutomations.ownerId, ownerId), eq(userAutomations.workspaceId, workspace.id))).orderBy(asc(userAutomations.createdAt)); return rows.map(safeAutomation); }
export async function getUserAutomation(ownerId: number, id: number) { const database = await getDb(); const workspace = await getOrCreateWorkspace(ownerId); return (await database.select().from(userAutomations).where(and(eq(userAutomations.id, id), eq(userAutomations.ownerId, ownerId), eq(userAutomations.workspaceId, workspace.id))).limit(1))[0]; }

export async function createUserAutomation(ownerId: number, input: { name: string; instructions: string; frequency: UserAutomationFrequency; scheduleCron: string; scheduleTimezone: string; executionPrompt: string; args: Record<string, unknown>; definition: Record<string, unknown> }) {
  const database = await getDb(); const workspace = await getOrCreateWorkspace(ownerId);
  const [created] = await database.insert(userAutomations).values({ ownerId, workspaceId: workspace.id, name: input.name, instructions: input.instructions, frequency: input.frequency, scheduleCron: input.scheduleCron, scheduleTimezone: input.scheduleTimezone, executionPrompt: input.executionPrompt, args: input.args, definition: input.definition, enabled: false }).returning();
  if (!created) throw new Error("Nova could not create the automation."); return safeAutomation(created);
}

/**
 * A definition sent by a client (an edit preview apply, a manual save)
 * must never replace the server's runtime bookkeeping - the mission chat id
 * and last-run summary live in `definition.runtime` and are written only by
 * the runner. Overlaying them back keeps a definition-replacing edit from
 * orphaning the conversation the next run continues in.
 */
export function withPreservedRuntime(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  const runtime = existing?.runtime;
  if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) return incoming;
  return { ...incoming, runtime };
}

/**
 * The wall-clock marker is server-owned schedule state, like the runtime:
 * a definition-only edit (no schedule fields) must not silently unstamp a
 * wall-clock row and flip its unchanged cron back to the UTC reading.
 * Callers that deliberately change the schedule's semantics pass the new
 * definition through the schedule path instead (which restamps), or clear
 * the marker explicitly.
 */
export function withPreservedScheduleSemantics(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  if (!isWallClockSchedule(existing)) return incoming;
  return { ...incoming, scheduleSemantics: WALL_CLOCK_SCHEDULE_SEMANTICS };
}

export type UpdateUserAutomationOptions = {
  /**
   * Optimistic-concurrency guard: the UPDATE only matches a row still at
   * this `updatedAt`, so two editors who both opened the same version
   * cannot both save — the loser matches zero rows and gets `undefined`
   * back instead of silently overwriting the winner.
   */
  expectedUpdatedAt?: Date | null;
  /**
   * Atomically removes the wall-clock marker from the stored definition
   * (JSONB `-` key) instead of writing back a definition snapshot, so a
   * concurrent runner write to `definition.runtime` is never clobbered.
   */
  clearScheduleSemantics?: boolean;
  /**
   * Atomically overlays the stored definition's `runtime` block onto the
   * incoming definition inside the UPDATE itself, so a runner write that
   * lands while the caller plans can never be overwritten by a definition
   * snapshot taken earlier - even when the runner reuses its claim
   * timestamp and the `expectedUpdatedAt` guard still matches. The
   * incoming (revised) definition is the merge base: keys it omits are
   * gone, and only the stored runtime block is carried over.
   */
  preserveStoredRuntime?: boolean;
};

export async function updateUserAutomation(ownerId: number, id: number, input: { name?: string; instructions?: string; frequency?: UserAutomationFrequency; scheduleCron?: string; scheduleTimezone?: string; executionPrompt?: string; args?: Record<string, unknown>; definition?: Record<string, unknown>; enabled?: boolean }, options?: UpdateUserAutomationOptions) {
  const database = await getDb(); const existing = await getUserAutomation(ownerId, id); if (!existing) return undefined;
  const update: Partial<typeof userAutomations.$inferInsert> = { updatedAt: new Date() };
  for (const key of ["name", "instructions", "scheduleCron", "scheduleTimezone", "executionPrompt", "args", "definition", "enabled"] as const) { if (input[key] !== undefined) (update as any)[key] = input[key]; }
  if (input.frequency !== undefined) update.frequency = input.frequency;
  if (options?.clearScheduleSemantics) {
    update.definition = sql`${userAutomations.definition} - 'scheduleSemantics'` as unknown as Record<string, unknown>;
  }
  if (options?.preserveStoredRuntime && input.definition !== undefined && !options?.clearScheduleSemantics) {
    // Start from the revised definition and overlay ONLY the stored
    // runtime, as the outermost operation, so the stored block wins over
    // anything in the incoming definition - including a stale runtime
    // snapshot the caller embedded when it read the row - while keys the
    // revision dropped stay dropped. When the stored definition has no
    // runtime key the build yields a JSON null value, which would install
    // a bogus `runtime: null`; coalesce the extracted block to '{}' and
    // strip the key afterwards when it is still absent, so a runtime-less
    // row stays runtime-less. (A stored runtime that is literally JSON
    // null is indistinguishable here and is treated as absent - the
    // runner never writes one.)
    const incoming = JSON.stringify(input.definition);
    update.definition = sql`(${incoming}::jsonb || jsonb_build_object('runtime', coalesce(${userAutomations.definition} -> 'runtime', '{}'::jsonb))) - case when coalesce(${userAutomations.definition} -> 'runtime', 'null'::jsonb) = 'null'::jsonb then 'runtime' else '' end` as unknown as Record<string, unknown>;
  }
  // Re-anchor the next fire to now only when the schedule actually starts
  // being enforced (the row is enabled) or its shape changes (the cron value
  // really differs). Without the first clause a row created days ago would
  // look due the moment it was switched on and fire immediately; without the
  // second, a cron-only edit (no `enabled` in the payload) would keep the old
  // anchor and fire instantly, while a name-only edit would wrongly reset a
  // pending occurrence and push it to tomorrow.
  const effectiveEnabled = input.enabled ?? existing.enabled;
  const cronChanged = input.scheduleCron !== undefined && input.scheduleCron !== existing.scheduleCron;
  // The timezone is part of the schedule's meaning under wall-clock
  // semantics: the same cron text in a new zone fires at a different
  // instant, so it re-anchors exactly like a cron change.
  const timezoneChanged = input.scheduleTimezone !== undefined && input.scheduleTimezone !== existing.scheduleTimezone;
  // The interpretation can change with neither field moving: stamping a
  // legacy row (or clearing the stamp, as a preset-frequency update does)
  // changes which instant the unchanged cron text fires at. Keeping the
  // old anchor would then read a just-passed occurrence as overdue and
  // dispatch immediately, so a semantics flip re-anchors like any other
  // schedule change.
  const incomingWallClock = options?.clearScheduleSemantics
    ? false
    : input.definition !== undefined
      ? isWallClockSchedule(input.definition)
      : isWallClockSchedule(existing.definition ?? {});
  const semanticsChanged = incomingWallClock !== isWallClockSchedule(existing.definition ?? {});
  if (effectiveEnabled && (!existing.enabled || cronChanged || timezoneChanged || semanticsChanged)) {
    update.lastRunAt = update.updatedAt;
  }
  const [updated] = await database.update(userAutomations).set(update).where(and(
    eq(userAutomations.id, existing.id),
    ...(options?.expectedUpdatedAt ? [eq(userAutomations.updatedAt, options.expectedUpdatedAt)] : []),
  )).returning(); return updated ? safeAutomation(updated) : undefined;
}
export async function deleteUserAutomation(ownerId: number, id: number) { const database = await getDb(); const existing = await getUserAutomation(ownerId, id); if (!existing) return false; await database.delete(userAutomations).where(eq(userAutomations.id, existing.id)); return true; }

type AutomationRuntime = { chatId?: string; lastRunStatus?: "completed" | "continuing"; lastRunAt?: string; lastRunSummary?: string; lastArtifactId?: number };

export async function runUserAutomationById(id: number, now = new Date(), options?: { expectedNextFireAt?: Date }) {
  const database = await getDb(); const automation = (await database.select().from(userAutomations).where(eq(userAutomations.id, id)).limit(1))[0]; if (!automation || !automation.enabled) return { skipped: true };
  // A tick hands each due row to a fresh invocation (or runs it inline), so
  // the schedule can change between the scan that found the row due and
  // this run. When the caller carries the occurrence it proved due, re-
  // prove it against the row as read now: an edit that moved the next fire
  // (cron, timezone, or semantics) skips this dispatch instead of running
  // the new schedule at the old schedule's moment. Operator replays omit
  // the expectation and run regardless.
  if (options?.expectedNextFireAt) {
    const { nextUserAutomationFireAfter } = await import("./scheduler");
    const currentNext = nextUserAutomationFireAfter(automation, automation.lastRunAt ?? automation.createdAt);
    if (!currentNext || currentNext.getTime() !== options.expectedNextFireAt.getTime()) return { skipped: true };
  }
  // Reserve this occurrence before any side effects. The UPDATE only matches
  // while lastRunAt still holds the value this scan read, so two dispatchers
  // (a run that outlives the 30-second tick, or a failing run that would
  // otherwise stay due forever) cannot start the same mission twice: the loser
  // matches zero rows and skips. The occurrence is consumed either way -
  // matching cron semantics, one fire per scheduled time - and a failure is
  // reported through lastError instead of being retried every tick.
  const previousRunAt = automation.lastRunAt;
  const claimed = await database.update(userAutomations)
    .set({ lastRunAt: now, updatedAt: now })
    .where(and(
      eq(userAutomations.id, automation.id),
      eq(userAutomations.enabled, true),
      previousRunAt === null ? isNull(userAutomations.lastRunAt) : eq(userAutomations.lastRunAt, previousRunAt),
    ))
    .returning({ id: userAutomations.id });
  if (!claimed.length) return { skipped: true };
  const definition = (automation.definition ?? {}) as Record<string, unknown>;
  const runtime = definition.runtime && typeof definition.runtime === "object" ? definition.runtime as AutomationRuntime : {};
  let chatId = runtime.chatId;
  if (!chatId || typeof chatId !== "string" || !(await getChatForUser(automation.ownerId, chatId))) {
    const chat = await createChatForUser(automation.ownerId, ("Automation: " + automation.name).slice(0, 160));
    if (!chat) throw new Error("Nova could not create the automation mission conversation.");
    chatId = chat.id;
  }
  const missionDefinition = { ...definition, runtime: { ...runtime, chatId } };
  // The runner owns only `definition.runtime`. Writing the whole snapshot
  // definition back would clobber a concurrent edit (including its
  // schedule-semantics stamp, which the scheduler reads) when this run
  // finishes. Merge just the runtime key into the stored JSONB instead.
  const mergeRuntime = (nextRuntime: AutomationRuntime) =>
    sql`coalesce(${userAutomations.definition}, '{}'::jsonb) || ${JSON.stringify({ runtime: nextRuntime })}::jsonb`;
  try {
    await database.update(userAutomations).set({ definition: mergeRuntime(missionDefinition.runtime) as unknown as Record<string, unknown>, updatedAt: now }).where(eq(userAutomations.id, automation.id));
    const prompt = buildAutonomousMissionPrompt({ name: automation.name, instructions: automation.instructions, executionPrompt: automation.executionPrompt, args: automation.args, definition: missionDefinition, now, previousRunAt: automation.lastRunAt, previousRunError: automation.lastError });
    const result = await executeWebAgentRun({ ownerId: automation.ownerId, chatId, content: prompt, requestStartedAtMs: now.getTime() });
    const report = String(result.message?.content ?? "").trim();
    if (!report) throw new Error("Nova completed the mission without a report.");
    const safeName = automation.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "automation";
    const artifact = await createWorkspaceFileForUser(automation.ownerId, { name: safeName + "-" + now.toISOString().slice(0, 10) + ".md", content: "# " + automation.name + "\n\n" + report + "\n", mimeType: "text/markdown" });
    if (!artifact) throw new Error("Nova could not save the automation report.");
    const nextRuntime: AutomationRuntime = { ...runtime, chatId, lastRunAt: now.toISOString(), lastRunStatus: result.outOfBudget ? "continuing" : "completed", lastRunSummary: report.slice(-2000), lastArtifactId: artifact.id };
    await database.update(userAutomations).set({ lastError: null, definition: mergeRuntime(nextRuntime) as unknown as Record<string, unknown>, updatedAt: now }).where(eq(userAutomations.id, automation.id));
    // Re-assert the claimed anchor only if it is still this run's claim: a
    // schedule edit made while the mission ran re-anchored `lastRunAt` to
    // the edit moment, and writing the claim time back would move the
    // anchor backwards under the new schedule (an immediate re-dispatch).
    await database.update(userAutomations).set({ lastRunAt: now }).where(and(eq(userAutomations.id, automation.id), eq(userAutomations.lastRunAt, now)));
    return { skipped: false, success: true, artifactId: artifact.id, chatId, runId: result.runId, outOfBudget: result.outOfBudget };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Nova could not complete this automation.";
    // lastError is rendered verbatim in Settings: only "Nova ..." messages
    // may be stored there; anything else (query errors, provider internals)
    // becomes a fixed generic line.
    const userFacing = message.startsWith("Nova ") ? message : "Nova could not complete this automation. Please try again later.";
    await database.update(userAutomations).set({ lastError: userFacing.slice(0, 1200), updatedAt: now }).where(eq(userAutomations.id, automation.id));
    return { skipped: false, success: false, error: message, chatId };
  }
}
