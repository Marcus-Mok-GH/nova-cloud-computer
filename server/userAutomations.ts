import { asc, and, eq, isNull } from "drizzle-orm";
import { createWorkspaceFileForUser, createChatForUser, getChatForUser, getOrCreateWorkspace } from "./db";
import { requireDb } from "./db/core";
import { executeWebAgentRun } from "./agentRuns";
import { buildAutonomousMissionPrompt } from "./autonomousMission";
import { userAutomations, type UserAutomation } from "../drizzle/schema";

async function getDb() {
  try {
    return await requireDb();
  } catch {
    throw new Error("Nova can't reach your workspace data right now. Please try again shortly.");
  }
}

export const USER_AUTOMATION_CRONS = { hourly: "0 0 * * * *", daily: "0 0 9 * * *", weekdays: "0 0 9 * * 1-5", weekly: "0 0 9 * * 1" } as const;
export type UserAutomationFrequency = keyof typeof USER_AUTOMATION_CRONS | "custom";

function safeAutomation(row: UserAutomation) {
  return { id: row.id, name: row.name, instructions: row.instructions, frequency: row.frequency, scheduleCron: row.scheduleCron, scheduleTimezone: row.scheduleTimezone, executionPrompt: row.executionPrompt, args: row.args, definition: row.definition, enabled: row.enabled, scheduleActive: row.enabled, lastRunAt: row.lastRunAt, lastError: row.lastError, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

export async function listUserAutomations(ownerId: number) { const database = await getDb(); const workspace = await getOrCreateWorkspace(ownerId); const rows = await database.select().from(userAutomations).where(and(eq(userAutomations.ownerId, ownerId), eq(userAutomations.workspaceId, workspace.id))).orderBy(asc(userAutomations.createdAt)); return rows.map(safeAutomation); }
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

export async function updateUserAutomation(ownerId: number, id: number, input: { name?: string; instructions?: string; frequency?: UserAutomationFrequency; scheduleCron?: string; scheduleTimezone?: string; executionPrompt?: string; args?: Record<string, unknown>; definition?: Record<string, unknown>; enabled?: boolean }) {
  const database = await getDb(); const existing = await getUserAutomation(ownerId, id); if (!existing) return undefined;
  const update: Partial<typeof userAutomations.$inferInsert> = { updatedAt: new Date() };
  for (const key of ["name", "instructions", "scheduleCron", "scheduleTimezone", "executionPrompt", "args", "definition", "enabled"] as const) { if (input[key] !== undefined) (update as any)[key] = input[key]; }
  if (input.frequency !== undefined) update.frequency = input.frequency;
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
  if (effectiveEnabled && (!existing.enabled || cronChanged || timezoneChanged)) {
    update.lastRunAt = update.updatedAt;
  }
  const [updated] = await database.update(userAutomations).set(update).where(eq(userAutomations.id, existing.id)).returning(); return updated ? safeAutomation(updated) : undefined;
}
export async function deleteUserAutomation(ownerId: number, id: number) { const database = await getDb(); const existing = await getUserAutomation(ownerId, id); if (!existing) return false; await database.delete(userAutomations).where(eq(userAutomations.id, existing.id)); return true; }

type AutomationRuntime = { chatId?: string; lastRunStatus?: "completed" | "continuing"; lastRunAt?: string; lastRunSummary?: string; lastArtifactId?: number };

export async function runUserAutomationById(id: number, now = new Date()) {
  const database = await getDb(); const automation = (await database.select().from(userAutomations).where(eq(userAutomations.id, id)).limit(1))[0]; if (!automation || !automation.enabled) return { skipped: true };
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
    const chat = await createChatForUser(automation.ownerId, "Autonomous mission: " + automation.name);
    if (!chat) throw new Error("Nova could not create the automation mission conversation.");
    chatId = chat.id;
  }
  const missionDefinition = { ...definition, runtime: { ...runtime, chatId } };
  try {
    await database.update(userAutomations).set({ definition: missionDefinition, updatedAt: now }).where(eq(userAutomations.id, automation.id));
    const prompt = buildAutonomousMissionPrompt({ name: automation.name, instructions: automation.instructions, executionPrompt: automation.executionPrompt, args: automation.args, definition: missionDefinition, now, previousRunAt: automation.lastRunAt, previousRunError: automation.lastError });
    const result = await executeWebAgentRun({ ownerId: automation.ownerId, chatId, content: prompt, requestStartedAtMs: now.getTime() });
    const report = String(result.message?.content ?? "").trim();
    if (!report) throw new Error("Nova completed the mission without a report.");
    const safeName = automation.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "automation";
    const artifact = await createWorkspaceFileForUser(automation.ownerId, { name: safeName + "-" + now.toISOString().slice(0, 10) + ".md", content: "# " + automation.name + "\n\n" + report + "\n", mimeType: "text/markdown" });
    if (!artifact) throw new Error("Nova could not save the automation report.");
    const nextDefinition = { ...missionDefinition, runtime: { ...runtime, chatId, lastRunAt: now.toISOString(), lastRunStatus: result.outOfBudget ? "continuing" : "completed", lastRunSummary: report.slice(-2000), lastArtifactId: artifact.id } };
    await database.update(userAutomations).set({ lastRunAt: now, lastError: null, definition: nextDefinition, updatedAt: now }).where(eq(userAutomations.id, automation.id));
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
