import express from "express";
import { createBrowserRecordingHandler } from "./browserRecordingRoute";
import { NOVA_SIGNATURE_HEADER, verifySelfCallSignature } from "./selfCall";
import { getDb, kickChainSync, pingDatabase } from "./db";
import { getWorkspaceComputer } from "./db";
import { collectServiceStatus } from "./status";
import { inferenceApiRouter } from "./inferenceApi";
import { HttpError } from "@shared/_core/errors";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { appRouter } from "./routers";
import { createContext } from "./_core/context";
import { sdk } from "./_core/sdk";
import { runAutomationById } from "./automations";
import { getUserAutomation, createUserAutomation, deleteUserAutomation, listUserAutomations, runUserAutomationById, updateUserAutomation, USER_AUTOMATION_CRONS, withPreservedRuntime, withPreservedScheduleSemantics } from "./userAutomations";
import { buildScheduleCron, deriveScheduleForm, withWallClockSchedule, type AutomationFrequency } from "@shared/automationSchedule";
import { dispatchDueAutomations } from "./scheduler";
import { isValidCron, isValidTimezone } from "./cron";
import { automationPlannerRouter } from "./automationPlannerRoute";
import { findWorkspaceOwnerByTelegramLinkCode, findWorkspaceOwnerByTelegramToken, getTelegramCredentialsForUser, deleteChatForUser, listChatsForUser, listMessagelessChatsForUser, updateTelegramChatForUser, createChatForUser, createWorkspaceFileForUser, isUserBanned, cancelActiveAgentVmRunsForUser, requestAgentStopForUser, claimTelegramUpdate, claimAgentRunContinuation, claimRunningProcess, getAgentRunById, hasOpenEditorProcessForChat, enqueueInferenceQueueItem, getInferenceQueuePosition, cancelWaitingInferenceQueueItemsForUser, activatePriorityWindowForUser } from "./db";
import { priorityActiveMessage, queuePositionMessage, shouldQueue } from "./peakQueue";
import { kickPeakQueue } from "./peakQueueScheduler";
import { advancePeakQueue } from "./peakQueueWorker";
import { autoTitleChatForUser } from "./workspace/workspaceAgent";
import { handleAgentMailInboundEvent } from "./agentEmailReplies";
import { verifyAgentMailWebhookSignature } from "./agentmail";
import { executeTelegramAgentRun, executeWebAgentRun, CONTINUATION_PROMPT, NOVA_WEB_APP_URL } from "./agentRuns";
import { ENV } from "./_core/env";
import { trackBackgroundWork } from "./backgroundWork";
import { handleWhopWebhook, isWhopConfigured } from "./whop";
import { createWaitlistHandler } from "./waitlist";
import { handleTestAccountSignIn } from "./testAccountSignIn";
import { workspaceApiRouter } from "./workspaceApi";
import { normalizeBinaryDataUri } from "./workspace/workspaceSync";
import {
  prepareSupportQuestion,
  streamSupportAnswer,
  supportClientKey,
  SupportBotError,
} from "./supportBot";
import { answerTelegramCallbackQuery, sendTelegramMessage, telegramUploadFromMessage, downloadTelegramUpload } from "./telegram";
import { transcribeAudio } from "./transcription";
import { MAX_SPEECH_REQUEST_CHARS, synthesizeSpeech } from "./speech";
import { readChatImageAttachments, chatImageAttachmentFileName } from "./chatImages";
import { readChatFileAttachments, chatFileAttachmentFileName, chatFileStampedFileName, buildChatUploadContext } from "./chatFiles";
import { UPLOADS_FOLDER, uploadsFolderId } from "./uploadFolder";

/** Preserve the complete server diagnostic when a chat stream fails. */
function fullChatErrorLog(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const detail = [
      `${current.name}: ${current.message}`,
      current.stack && current.stack !== `${current.name}: ${current.message}`
        ? current.stack
        : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (detail && !parts.includes(detail)) parts.push(detail);
    current = (current as Error & { cause?: unknown }).cause;
  }
  return parts.join("\n\nCaused by:\n\n") || error.message || "Unknown error";
}

/**
 * Re-exported so the co-deployed Vercel function can bootstrap the schema from
 * the same prebuilt bundle that already ships and runs in production, instead
 * of pulling the migrator into the function's own module graph.
 */
export { ensureDatabaseSchema, ensureServingDatabaseSchema } from "./migrate";
// Re-exported so the co-deployed Vercel function can kick the recovery sweep on any API traffic, so processes the platform killed earlier are resumed from the database.
export { kickRunningProcessRecovery } from "./runningProcesses";
// Re-exported so the co-deployed Vercel function can kick the automation
// scheduler on any API traffic: a throttled, fire-and-forget tick scans the
// enabled automation rows and runs whatever is due, so scheduled work keeps
// progressing even between the scheduler's own interval ticks.
export { kickSchedulerTick } from "./scheduler";
// Re-exported so the co-deployed Vercel function can kick chain sync on any
// API traffic: serverless instances have no long-lived loop, so ordinary
// requests are what keep the serving database's journal replaying to the
// fallbacks between invocations.
export { ensureChainSyncCaptureReady, kickChainSync } from "./db/core";
export { handleWhopWebhook, isWhopConfigured } from "./whop";
import { MAX_PROCESS_RESUME_ATTEMPTS, PROCESS_STALE_AFTER_MS, resumeRunningProcess } from "./runningProcesses";
import type { RunningProcess } from "../drizzle/schema";

/** Kept short so a hung database cannot stall deploy readiness checks. */
const HEALTH_DATABASE_PROBE_TIMEOUT_MS = 1500;
const HEALTH_DATABASE_WARNING_INTERVAL_MS = 60_000;
let lastHealthDatabaseWarningAt = 0;

const MAX_TELEGRAM_CHATS = 100;
/**
 * Only empty (message-less) chats are ever deleted - a conversation that holds
 * even one message survives, so the prune can no longer wipe a user's chat
 * history. (The old behaviour deleted the N oldest chats unconditionally.)
 */
async function pruneChatsIfNeeded(ownerId: number): Promise<void> { const chats = await listChatsForUser(ownerId); if (chats.length <= MAX_TELEGRAM_CHATS) return; const excess = chats.length - MAX_TELEGRAM_CHATS; const deletable = await listMessagelessChatsForUser(ownerId, excess); if (deletable.length === 0) { console.info(`[Telegram webhook] chat prune for owner ${ownerId} left ${excess} chats alone: every excess chat contains messages (conversations are never auto-deleted).`); return; } await Promise.all(deletable.map(c => deleteChatForUser(ownerId, c.id))); console.info(`[Telegram webhook] pruned ${deletable.length} empty chats for owner ${ownerId}`); }
async function getOrCreateLatestTelegramChat(ownerId: number): Promise<string> { const existing = (await listChatsForUser(ownerId))[0]; if (existing) return existing.id; const created = await createChatForUser(ownerId, "Telegram Chat"); if (!created) throw new Error("Nova could not create a Telegram conversation."); return created.id; }
/**
 * Media type handed to the transcription provider for an upload that carries
 * speech. Telegram reports audio/ogg for voice notes and video/mp4 for round
 * video notes, but audio shared as a file can arrive with a generic mime type
 * - fall back to the extension so the provider still receives a format it
 * accepts (OpenAI-compatible endpoints take mp3, mp4, m4a, wav, ogg, webm).
 */
function speechUploadMime(mimeType: string, fileName: string): string {
  if (/^(audio|video)\//i.test(mimeType || "")) return mimeType;
  const extension = /\.([a-z0-9]+)$/i.exec(fileName || "")?.[1]?.toLowerCase() ?? "";
  const byExtension: Record<string, string> = { mp3: "audio/mpeg", mpeg: "audio/mpeg", mp4: "audio/mp4", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", webm: "audio/webm", amr: "audio/amr" };
  return byExtension[extension] ?? (mimeType || "audio/ogg");
}

export const app = express(); app.disable("x-powered-by");
app.use((_req, res, next) => { res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("X-Frame-Options", "DENY"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)"); res.setHeader("Cross-Origin-Opener-Policy", "same-origin"); res.setHeader("Cross-Origin-Resource-Policy", "same-origin"); res.setHeader("Cache-Control", "private, no-store, max-age=0"); if (process.env.NODE_ENV === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains"); next(); });
/**
 * AgentMail (Svix) inbound webhook. Registered before the JSON body parser so
 * the raw bytes survive for signature verification, and it acks as soon as the
 * signature and payload are valid - the agent run happens in the background
 * because it can far outlast the provider's delivery timeout. Svix redelivers
 * anything not acknowledged, and the inbound claim is exactly-once, so an ack
 * is always safe.
 */
app.post(
  "/api/agentmail/webhook",
  express.raw({ type: "application/json", limit: "2mb" }),
  (req: express.Request, res: express.Response) => {
    const secret = ENV.agentmailWebhookSecret;
    if (!secret) return res.status(404).json({ error: "webhooks-disabled" });
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body.toString("utf8")
      : typeof req.body === "string"
        ? req.body
        : "";
    if (
      !verifyAgentMailWebhookSignature({
        rawBody,
        headers: req.headers as Record<string, string | string[] | undefined>,
        secret,
      })
    ) {
      return res.status(401).json({ error: "bad-signature" });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return res.status(400).json({ error: "bad-payload" });
    }
    res.status(200).json({ ok: true });
    trackBackgroundWork(
      handleAgentMailInboundEvent(payload).catch(error =>
        console.error("[AgentMail] webhook processing failed", error)
      )
    );
  }
);
/**
 * Whop billing webhook (Nova Pro subscription + one-time priority).
 * Registered before the JSON body parser for the same reason as AgentMail
 * above: signature verification needs the untouched raw bytes, and a body
 * parsed by express.json would make every signed delivery fail verification.
 */
app.post(
  "/api/whop/webhook",
  express.raw({ type: "application/json", limit: "2mb" }),
  async (req: express.Request, res: express.Response) => {
    if (!isWhopConfigured() || !process.env.WHOP_WEBHOOK_SECRET?.trim()) {
      return res.status(404).json({ error: "whop-webhooks-disabled" });
    }
    try {
      const outcome = await handleWhopWebhook(req.body as Buffer, {
        "webhook-id": req.headers["webhook-id"] as string | undefined,
        "webhook-timestamp": req.headers["webhook-timestamp"] as string | undefined,
        "webhook-signature": req.headers["webhook-signature"] as string | undefined,
      });
      return res.status(200).json({ ok: true, ...outcome });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isSignatureFailure =
        /signature|Missing Whop webhook headers|timestamp is outside|payload is malformed|billing webhooks are not configured/i.test(
          message,
        );
      if (isSignatureFailure) {
        console.error("[Whop] webhook verification failed", error);
        return res.status(400).json({ error: "bad-signature" });
      }
      console.error("[Whop] webhook handling failed", error);
      return res.status(500).json({ error: "webhook-handler-failed" });
    }
  }
);
// Base64 chat image attachments make the default 1mb JSON limit too small;
// 4mb stays under Vercel's 4.5mb serverless request-body cap.
app.use(express.json({ limit: "4mb" })); app.use(express.urlencoded({ limit: "1mb", extended: true }));
app.post("/api/test-account/sign-in", handleTestAccountSignIn);
app.use("/api/trpc", createExpressMiddleware({ router: appRouter, createContext }));
app.use(automationPlannerRouter);
app.use("/api/v1", inferenceApiRouter);
// The workspace API: a second key type that drives the agent's computer.
app.use("/api/workspace/v1", workspaceApiRouter);
async function authenticatedUser(req: express.Request, res: express.Response) { const user = await sdk.authenticateRequest(req); if (!user) { res.status(401).json({ error: "Unauthorized" }); return null; } return user; }
app.get("/api/browser/recording/:id", createBrowserRecordingHandler());
/**
 * Public: the pre-launch waitlist is the only action available to a signed-out
 * visitor, so it cannot require a session. It stores nothing locally - the
 * address goes straight to Buttondown - so it keeps working while the database
 * is unavailable.
 */
app.post("/api/waitlist", createWaitlistHandler());

/**
 * Streamed public Q&A for the landing-page widget.
 *
 * Deliberately unauthenticated and database-free: validation and the limiter
 * run before the response starts, then each gateway delta is written as an
 * SSE event. The widget reads the deltas as they arrive instead of waiting for
 * a finished answer. `api/[...path].ts` routes this path around the schema
 * bootstrap too, so the bot keeps answering while the database is down.
 */
app.post("/api/support/stream", async (req: express.Request, res: express.Response) => {
  const clientKey = supportClientKey(req);
  // Validate and rate-limit BEFORE the headers are committed, so a rejected
  // request still gets a real HTTP status the client can act on.
  let messages;
  try {
    messages = prepareSupportQuestion(req.body?.messages, clientKey);
  } catch (error) {
    if (error instanceof SupportBotError) {
      const status = error.kind === "rate_limit" ? 429 : error.kind === "invalid" ? 400 : 503;
      res.status(status).json({ error: error.message });
      return;
    }
    res.status(400).json({ error: "Ask a question about Nova to get started." });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  const writeEvent = (event: unknown) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    const result = await streamSupportAnswer(messages, chunk => writeEvent({ delta: chunk }));
    writeEvent({ done: true, model: result.model });
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (error) {
    if (!res.headersSent) {
      const status = error instanceof SupportBotError && error.kind === "rate_limit" ? 429 : 503;
      res.status(status).json({ error: (error as Error).message || "The assistant could not answer just now." });
      return;
    }
    // The stream is already open: report the failure as an event so the widget
    // can show it next to the partial answer.
    writeEvent({
      error: error instanceof SupportBotError ? error.message : "The assistant could not answer just now.",
    });
    res.write("data: [DONE]\n\n");
    res.end();
  }
});

app.get("/api/user-automations", async (req, res) => { try { const user = await authenticatedUser(req, res); if (!user) return; return res.json(await listUserAutomations(user.id)); } catch (error) { console.error("User automation list failed", error); return res.status(500).json({ error: "Could not load automations." }); } });
/**
 * Creates an automation. Two shapes are accepted:
 *  - Structured (the manual editor): frequency + time/weekdays (or a raw
 *    customCron) + scheduleTimezone. The cron is built here, server-side,
 *    and stamped wall-clock so the scheduler reads it in that timezone.
 *  - Legacy preset: just a frequency, mapped to the historical UTC preset
 *    crons exactly as before, for older API callers.
 * With `enabled: true` the row is switched on in the same call; if that
 * fails the half-created row is removed rather than left behind silently.
 */
app.post("/api/user-automations", async (req, res) => {
  try {
    const user = await authenticatedUser(req, res); if (!user) return;
    const body = req.body ?? {};
    const { name, instructions } = body;
    if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 120) return res.status(400).json({ error: "Give the automation a name." });
    if (typeof instructions !== "string" || instructions.trim().length < 3 || instructions.trim().length > 8000) return res.status(400).json({ error: "Describe what the automation should do." });
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") return res.status(400).json({ error: "Invalid automation." });
    if (body.scheduleTimezone !== undefined && (typeof body.scheduleTimezone !== "string" || !isValidTimezone(body.scheduleTimezone.trim()))) return res.status(400).json({ error: "That timezone is not valid." });
    const frequency = body.frequency === undefined ? "daily" : String(body.frequency);
    if (!(frequency in USER_AUTOMATION_CRONS) && frequency !== "custom") return res.status(400).json({ error: "Invalid automation schedule." });
    let executionPrompt = instructions.trim();
    if (typeof body.executionPrompt === "string" && body.executionPrompt.trim().length > 0) {
      if (body.executionPrompt.trim().length > 8000) return res.status(400).json({ error: "Describe what the automation should do." });
      executionPrompt = body.executionPrompt.trim();
    }
    const timezone = typeof body.scheduleTimezone === "string" ? body.scheduleTimezone.trim() : "UTC";
    let scheduleCron: string;
    let definition: Record<string, unknown> = {};
    const rawCron = typeof body.customCron === "string" && body.customCron.trim() ? body.customCron.trim()
      : typeof body.scheduleCron === "string" && body.scheduleCron.trim() ? body.scheduleCron.trim() : null;
    if (rawCron) {
      if (!isValidCron(rawCron)) return res.status(400).json({ error: "That schedule is not valid." });
      scheduleCron = rawCron;
    } else if (body.time !== undefined || body.weekdays !== undefined || body.scheduleTimezone !== undefined) {
      try {
        scheduleCron = buildScheduleCron({
          frequency: frequency as keyof typeof USER_AUTOMATION_CRONS | "custom",
          time: body.time === undefined ? "09:00" : String(body.time),
          weekdays: body.weekdays,
        });
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : "Invalid automation schedule." });
      }
    } else {
      // Legacy preset path: frequency presets only, UTC semantics as stored
      // by every caller that predates structured schedules.
      if (!(frequency in USER_AUTOMATION_CRONS)) return res.status(400).json({ error: "Invalid automation schedule." });
      scheduleCron = USER_AUTOMATION_CRONS[frequency as keyof typeof USER_AUTOMATION_CRONS];
      const created = await createUserAutomation(user.id, { name: name.trim(), instructions: instructions.trim(), frequency: frequency as any, scheduleCron, scheduleTimezone: "UTC", executionPrompt, args: {}, definition });
      if (body.enabled !== true) return res.status(201).json(created);
      try {
        const enabled = await updateUserAutomation(user.id, created.id, { enabled: true });
        return res.status(201).json(enabled ?? created);
      } catch (scheduleError) { await deleteUserAutomation(user.id, created.id).catch(() => {}); throw scheduleError; }
    }
    definition = withWallClockSchedule(definition);
    const created = await createUserAutomation(user.id, { name: name.trim(), instructions: instructions.trim(), frequency: frequency as any, scheduleCron, scheduleTimezone: timezone, executionPrompt, args: {}, definition });
    if (body.enabled !== true) return res.status(201).json(created);
    try {
      const enabled = await updateUserAutomation(user.id, created.id, { enabled: true });
      return res.status(201).json(enabled ?? created);
    } catch (scheduleError) { await deleteUserAutomation(user.id, created.id).catch(() => {}); throw scheduleError; }
  } catch (error) { console.error("User automation create failed", error); return res.status(500).json({ error: "Could not create automation." }); }
});

/**
 * Updates an automation: the manual editor's structured fields, a raw cron,
 * an applied natural-language edit plan, or a plain pause/resume. Schedule
 * fields are rebuilt server-side from the effective form (stored schedule
 * overlaid with what was sent) and stamped wall-clock; a definition sent by
 * the client always keeps the server's runtime block; and
 * `expectedUpdatedAt` turns a stale editor into a 409 instead of a silent
 * overwrite of a schedule that changed under it.
 */
app.patch("/api/user-automations/:id", async (req, res) => {
  try {
    const user = await authenticatedUser(req, res); if (!user) return;
    const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid automation." });
    const existing = await getUserAutomation(user.id, id); if (!existing) return res.status(404).json({ error: "Automation not found." });
    const body = req.body ?? {};
    const has = (key: string) => body[key] !== undefined;
    const plainObject = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value);

    let name: string | undefined;
    if (has("name")) {
      if (typeof body.name !== "string" || body.name.trim().length < 1 || body.name.trim().length > 120) return res.status(400).json({ error: "Give the automation a name." });
      name = body.name.trim();
    }
    let instructions: string | undefined;
    if (has("instructions")) {
      if (typeof body.instructions !== "string" || body.instructions.trim().length < 3 || body.instructions.trim().length > 8000) return res.status(400).json({ error: "Describe what the automation should do." });
      instructions = body.instructions.trim();
    }
    let executionPrompt: string | undefined;
    if (has("executionPrompt")) {
      if (typeof body.executionPrompt !== "string" || body.executionPrompt.trim().length < 1 || body.executionPrompt.trim().length > 8000) return res.status(400).json({ error: "Describe what the automation should do." });
      executionPrompt = body.executionPrompt.trim();
    }
    if (has("enabled") && typeof body.enabled !== "boolean") return res.status(400).json({ error: "Invalid automation." });
    let frequency: string | undefined;
    if (has("frequency")) {
      frequency = String(body.frequency);
      if (!(frequency in USER_AUTOMATION_CRONS) && frequency !== "custom") return res.status(400).json({ error: "Invalid automation schedule." });
    }
    let scheduleTimezone: string | undefined;
    if (has("scheduleTimezone")) {
      if (typeof body.scheduleTimezone !== "string" || !isValidTimezone(body.scheduleTimezone.trim())) return res.status(400).json({ error: "That timezone is not valid." });
      scheduleTimezone = body.scheduleTimezone.trim();
    }
    if (has("args") && !plainObject(body.args)) return res.status(400).json({ error: "Invalid automation." });
    if (has("definition") && !plainObject(body.definition)) return res.status(400).json({ error: "Invalid automation." });
    if (has("definition") && body.definition.requiresApproval === true) return res.status(422).json({ error: "Nova marked this automation as needing approval before it can run, so the change was not saved." });
    // The stale check is enforced in the UPDATE predicate itself (see the
    // updateUserAutomation call below), not by comparing here: two saves
    // that both read the same version must not both pass and overwrite.
    let expectedUpdatedAt: Date | undefined;
    if (has("expectedUpdatedAt")) {
      const parsed = typeof body.expectedUpdatedAt === "string" ? new Date(body.expectedUpdatedAt) : null;
      if (!parsed || Number.isNaN(parsed.getTime())) return res.status(400).json({ error: "Invalid automation." });
      expectedUpdatedAt = parsed;
    }

    const derived = deriveScheduleForm({ scheduleCron: existing.scheduleCron, scheduleTimezone: existing.scheduleTimezone, definition: existing.definition ?? {} });
    const wantsSchedule = has("time") || has("weekdays") || has("customCron") || has("scheduleCron") || has("frequency") || has("scheduleTimezone");
    let nextCron = existing.scheduleCron;
    let keepLegacySemantics = false;
    if (has("customCron") || has("scheduleCron")) {
      const raw = has("customCron") ? body.customCron : body.scheduleCron;
      if (typeof raw !== "string" || raw.trim().length < 1) return res.status(400).json({ error: "That schedule is not valid." });
      nextCron = raw.trim();
    } else if (has("time") || has("weekdays") || has("frequency")) {
      // A partial preset edit on an advanced row would need fields derived
      // from an expression the presets cannot read back — reject it. A
      // complete replacement (frequency + time, plus weekdays where the
      // frequency needs them) is fine: nothing is derived from the old
      // expression, it is simply replaced.
      const effectiveFrequency = frequency ?? derived.frequency;
      const completePresetReplacement =
        has("time") &&
        has("frequency") &&
        (effectiveFrequency === "weekly" || effectiveFrequency === "custom" ? has("weekdays") : true);
      if (derived.advanced && !completePresetReplacement) return res.status(400).json({ error: "This schedule doesn't fit the presets above. Edit its cron expression directly instead." });
      try {
        nextCron = buildScheduleCron({
          frequency: (frequency ?? derived.frequency) as AutomationFrequency,
          time: has("time") ? String(body.time) : derived.time,
          weekdays: has("weekdays") ? body.weekdays : derived.weekdays,
        });
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : "Invalid automation schedule." });
      }
    } else if (has("scheduleTimezone") && derived.legacy && derived.advanced) {
      // Advanced legacy rows were never converted (the raw expression is
      // shown as UTC), so a timezone-only change must not stamp the
      // unchanged cron as wall-clock in the new zone: that would move every
      // fire by the offset difference. Keep the row on UTC semantics with
      // its stored zone label — only the label changes here.
      keepLegacySemantics = true;
    } else if (has("scheduleTimezone") && derived.legacy && !derived.advanced) {
      // A timezone-only change on a legacy (UTC) row: preserve the fire
      // instant by re-expressing the same UTC pattern in the new zone,
      // rather than stamping the old UTC fields as wall-clock in the new
      // zone, which would move every fire by the offset difference.
      const converted = deriveScheduleForm({
        scheduleCron: existing.scheduleCron,
        scheduleTimezone,
        definition: {},
      });
      if (!converted.advanced) {
        try { nextCron = buildScheduleCron(converted); } catch { /* keep the stored cron */ }
      }
    }
    const nextEnabled = has("enabled") ? body.enabled : existing.enabled;
    if (nextEnabled && !isValidCron(nextCron)) return res.status(400).json({ error: "This automation has an invalid schedule." });

    let definition: Record<string, unknown> | undefined;
    if (has("definition")) definition = withPreservedRuntime(existing.definition ?? {}, body.definition);
    // The wall-clock marker is server-owned schedule state: a save that is
    // not a schedule edit (a definition-only patch) keeps the row's
    // current reading instead of whichever definition the client sent.
    // Saves carrying no definition write none at all, leaving the stored
    // marker (and any concurrent runner runtime) untouched.
    if (!wantsSchedule && definition !== undefined) definition = withPreservedScheduleSemantics(existing.definition ?? {}, definition);
    // Stamping flips a legacy row from UTC to wall-clock reading. That is
    // the point of a schedule edit - except when nothing about the schedule
    // actually changed on a row whose expression the presets cannot
    // represent: there the raw cron was not converted, so stamping would
    // silently shift every fire by the timezone offset on what was meant
    // to be a rename-class save. The timezone-only change on an advanced
    // legacy row keeps legacy semantics for the same reason (see above).
    const scheduleUnchangedReinterpretation =
      derived.legacy &&
      derived.advanced &&
      nextCron === existing.scheduleCron &&
      (scheduleTimezone ?? existing.scheduleTimezone) === existing.scheduleTimezone;
    if (wantsSchedule && !keepLegacySemantics && !scheduleUnchangedReinterpretation) definition = withWallClockSchedule(definition ?? existing.definition ?? {});
    const updated = await updateUserAutomation(user.id, id, {
      name,
      instructions,
      frequency: frequency as any,
      scheduleCron: wantsSchedule ? nextCron : undefined,
      scheduleTimezone,
      executionPrompt,
      args: has("args") ? body.args : undefined,
      definition,
      enabled: has("enabled") ? body.enabled : undefined,
    }, { expectedUpdatedAt });
    // Zero rows matched: either the row vanished (404) or a concurrent save
    // moved `updatedAt` after our read (409). The row was read moments ago
    // and callers holding an expected version are editing an open draft,
    // so a mismatch under an expected version is the stale case.
    if (!updated) {
      if (expectedUpdatedAt) return res.status(409).json({ error: "This automation changed since you opened it. Reload the list and try again." });
      return res.status(404).json({ error: "Automation not found." });
    }
    return res.json(updated);
  } catch (error) { console.error("User automation update failed", error); return res.status(500).json({ error: error instanceof Error ? error.message : "Could not update automation." }); }
});
app.delete("/api/user-automations/:id", async (req, res) => { try { const user = await authenticatedUser(req, res); if (!user) return; const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid automation." }); const existing = await getUserAutomation(user.id, id); if (!existing) return res.status(404).json({ error: "Automation not found." }); await deleteUserAutomation(user.id, id); return res.json({ success: true }); } catch (error) { console.error("User automation delete endpoint error", error); return res.status(500).json({ error: "Could not delete automation." }); } });
/**
 * True when a platform cron (Vercel Cron Jobs / Schedules) reached this
 * endpoint with the project's `CRON_SECRET` bearer token. Accepted alongside
 * the HMAC scheme so an optional platform schedule can drive the same tick
 * without another code change; unset means this path is simply unavailable.
 */
function cronBearerAuthorized(req: express.Request): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim();
  return Boolean(cronSecret) && req.headers.authorization === `Bearer ${cronSecret}`;
}

/**
 * Signed scheduler tick. Any invocation of this app (the in-process interval,
 * or an opportunistic kick attached to ordinary API traffic) signs an empty
 * body with the shared self-call secret; this endpoint scans the enabled
 * automation rows, runs everything due, and acks immediately so the runs keep
 * this invocation's background budget. Replaces the external Forge callbacks,
 * which are not available on this deployment.
 */
function handleScheduleTick(req: express.Request, res: express.Response) {
  const secret = ENV.agentContinueSecret;
  const hmacAuthorized = Boolean(secret) &&
    verifySelfCallSignature({
      secret,
      rawBody: JSON.stringify(req.body ?? {}),
      header: req.headers[NOVA_SIGNATURE_HEADER],
    });
  if (!hmacAuthorized && !cronBearerAuthorized(req))
    return secret ? res.status(401).json({ error: "bad-signature" }) : res.status(404).json({ error: "scheduler-disabled" });
  res.status(202).json({ ok: true });
  trackBackgroundWork(
    dispatchDueAutomations().catch(error =>
      console.error("[Scheduler] tick failed", error)
    )
  );
}
app.post("/api/agent/schedule/tick", handleScheduleTick);
// Vercel Cron Jobs invoke with GET; the beta Schedules feature uses POST.
app.get("/api/agent/schedule/tick", handleScheduleTick);

/**
 * Signed single-row run, used by the tick to execute one due automation in a
 * fresh background slice (or by an operator to replay one row by id).
 */
app.post("/api/agent/schedule/run", async (req, res) => {
  const secret = ENV.agentContinueSecret;
  if (!secret) return res.status(404).json({ error: "scheduler-disabled" });
  const raw = JSON.stringify(req.body ?? {});
  if (
    !verifySelfCallSignature({
      secret,
      rawBody: raw,
      header: req.headers[NOVA_SIGNATURE_HEADER],
    })
  )
    return res.status(401).json({ error: "bad-signature" });
  const userAutomationId = Number(req.body?.userAutomationId);
  const automationId = Number(req.body?.automationId);
  const hasUserRow = Number.isInteger(userAutomationId) && userAutomationId > 0;
  const hasWorkspaceRow = Number.isInteger(automationId) && automationId > 0;
  if (!hasUserRow && !hasWorkspaceRow)
    return res.status(400).json({ error: "bad-payload" });
  // Tick-dispatched user rows carry the occurrence the scan found due; the
  // runner re-proves it against the row's current schedule before firing.
  // Absent (operator replay) the run proceeds unconditionally.
  const expectedNextFireAt =
    typeof req.body?.nextFireAt === "string" && req.body.nextFireAt.length > 0
      ? new Date(req.body.nextFireAt)
      : undefined;
  res.status(202).json({ ok: true });
  const work: Promise<unknown> = hasUserRow
    ? runUserAutomationById(userAutomationId, new Date(), {
        expectedNextFireAt:
          expectedNextFireAt && !Number.isNaN(expectedNextFireAt.getTime())
            ? expectedNextFireAt
            : undefined,
      })
    : runAutomationById(automationId);
  trackBackgroundWork(
    work.catch(error => console.error("[Scheduler] scheduled run failed", error))
  );
});
app.get("/api/workspace/files/:id/preview", async (req, res) => {
  try {
    const user = await authenticatedUser(req, res);
    if (!user) return;
    const fileId = Number(req.params.id);
    if (!Number.isSafeInteger(fileId) || fileId <= 0)
      return res.status(400).json({ error: "Invalid file id." });
    const computer = await getWorkspaceComputer(user.id);
    const file = computer.files.find(candidate => candidate.id === fileId);
    if (!file) return res.status(404).json({ error: "File not found." });
    // Sync-marked binaries normalize to the plain data-URI form the client
    // preview validator understands; stored content is untouched.
    const content = normalizeBinaryDataUri(String(file.content ?? ""));
    const mimeType = String(file.mimeType || "text/plain").toLowerCase();
    const dataUri = /^data:([^;,]+);base64,/i.exec(content);
    const dataMimeType = dataUri?.[1]?.toLowerCase();
    if (/^data:/i.test(content)) {
      if (!dataMimeType || !/^image\/(?:png|jpeg|gif|webp)$/i.test(dataMimeType))
        return res.status(415).json({ error: "Binary data is not available in the inline preview." });
      if (content.length > 5_500_000)
        return res.status(413).json({ error: "This image is too large for the inline preview." });
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ content, mimeType: dataMimeType, truncated: false });
    }
    if (!/^(?:text\/|application\/(?:json|xml|javascript|x-javascript|yaml|x-yaml|toml|sql|x-sh|graphql)(?:$|\+))/i.test(mimeType))
      return res.status(415).json({ error: "This binary document type is not available in the inline preview." });
    res.setHeader("Cache-Control", "private, no-store");
    return res.json({ content: content.slice(0, 40_000), mimeType, truncated: content.length > 40_000 });
  } catch (error) {
    console.error("Workspace file preview endpoint failed", error);
    return res.status(500).json({ error: "Could not load the current file preview." });
  }
});
app.post("/api/chat/delete", async (req: express.Request, res: express.Response) => { try { const user = await authenticatedUser(req, res); if (!user) return; const chatId = typeof req.body?.chatId === "string" ? req.body.chatId.trim() : ""; if (!chatId || chatId.length > 24) return res.status(400).json({ error: "Missing or invalid chatId" }); const deleted = await deleteChatForUser(user.id, chatId); if (!deleted) return res.status(404).json({ error: "Chat not found" }); return res.status(200).json({ success: true }); } catch (error) { console.error("Chat delete endpoint error", error); return res.status(500).json({ error: "Nova could not delete this conversation." }); } });
app.post("/api/chat/stream", async (req: express.Request, res: express.Response) => { const writeEvent = (event: unknown) => { res.write(`data: ${JSON.stringify(event)}\n\n`); }; try { const user = await authenticatedUser(req, res); if (!user) return; const { chatId, content } = req.body ?? {}; const planApprovalRevision = req.body?.planApprovalRevision; if (planApprovalRevision !== undefined && (typeof planApprovalRevision !== "string" || !/^[a-f0-9]{64}$/.test(planApprovalRevision))) { res.status(400).json({ error: "Invalid plan approval revision." }); return; } const parsedImages = readChatImageAttachments(req.body ?? {}); if (parsedImages.error) { res.status(400).json({ error: parsedImages.error }); return; } const images = parsedImages.images; const parsedFiles = readChatFileAttachments(req.body ?? {}, images.reduce((sum, uri) => sum + uri.length, 0)); if (parsedFiles.error) { res.status(400).json({ error: parsedFiles.error }); return; } const files = parsedFiles.files; const uploadFolderId = images.length || files.length ? await uploadsFolderId(user.id) : null; const hasContent = typeof content === "string" && content.trim().length > 0; if (typeof chatId !== "string" || !chatId.trim() || chatId.length > 24 || (!hasContent && images.length === 0 && files.length === 0)) { res.status(400).json({ error: "Missing chatId or content" }); return; } const chatIdValue = chatId.trim(); const savedImages: Array<{ name: string; id: number }> = []; if (images.length) { const atMs = Date.now(); for (let index = 0; index < images.length; index += 1) { const attachment = chatImageAttachmentFileName(images[index], index, atMs); if (!attachment) continue; const saved = await createWorkspaceFileForUser(user.id, { name: attachment.name, content: images[index], mimeType: attachment.mimeType, folderId: uploadFolderId }); if (saved) savedImages.push({ name: saved.name, id: saved.id }); } } const savedFiles: Array<{ name: string; id: number; mimeType: string }> = []; if (files.length) { const filesAtMs = Date.now(); for (let index = 0; index < files.length; index += 1) { const safeName = chatFileAttachmentFileName(files[index], index, filesAtMs); let saved = await createWorkspaceFileForUser(user.id, { name: safeName, content: files[index].dataUri, mimeType: files[index].mimeType, folderId: uploadFolderId }); if (!saved) saved = await createWorkspaceFileForUser(user.id, { name: chatFileStampedFileName(safeName, filesAtMs), content: files[index].dataUri, mimeType: files[index].mimeType, folderId: uploadFolderId }); if (saved) savedFiles.push({ name: saved.name, id: saved.id, mimeType: files[index].mimeType }); } } const uploadContext = buildChatUploadContext(savedImages, savedFiles, files.length - savedFiles.length, uploadFolderId === null ? undefined : UPLOADS_FOLDER); const agentContent = hasContent ? content.trim() : `Uploaded ${savedImages[0]?.name ?? savedFiles[0]?.name ?? "an image"}`; res.setHeader("Content-Type", "text/event-stream"); res.setHeader("Cache-Control", "no-cache"); res.setHeader("Connection", "keep-alive"); res.flushHeaders();
      // A purchased priority window starts on this message. Settle it before
      // the agent runs, so the one-hour countdown is confirmed before any work.
      const activation = await activatePriorityWindowForUser(user.id).catch(() => ({ priority: false, justActivated: false, expiresAt: null as Date | null }));
      if (activation.justActivated) {
        writeEvent({ type: "priority", message: priorityActiveMessage(), expiresAt: activation.expiresAt?.toISOString() ?? null });
      }
      // Peak hours: admit the message to the queue and tell the sender their
      // place instead of holding the SSE connection open. The worker runs the
      // turn later and persists the reply, which the polling client picks up.
      if (shouldQueue()) {
        const item = await enqueueInferenceQueueItem({ ownerId: user.id, channel: "web", chatId: chatIdValue, content: agentContent, payload: { uploadContext, ...(images.length ? { images } : {}), ...(planApprovalRevision ? { planApprovalRevision } : {}), ...(hasContent ? { scheduleUserMessage: content } : {}), ...(typeof req.body?.timezone === "string" ? { scheduleTimezone: req.body.timezone } : {}), ...(typeof req.body?.locationLabel === "string" && req.body.locationLabel.trim() ? { locationLabel: req.body.locationLabel.trim().slice(0, 120) } : {}) } });
        const position = await getInferenceQueuePosition(item.id);
        writeEvent({ type: "queued", queueId: item.id, queuePosition: position, message: queuePositionMessage(position) });
        res.write("data: [DONE]\n\n");
        res.end();
        // No auto-title here: the worker titles the chat once the reply exists.
        kickPeakQueue();
        return;
      }
      await executeWebAgentRun({ ownerId: user.id, chatId: chatIdValue, content: hasContent ? content : agentContent, persistedUserMessage: agentContent, uploadContext, ...(images.length ? { imageAttachments: images } : {}), ...(planApprovalRevision ? { planApprovalRevision } : {}), requestStartedAtMs: Date.now(), scheduleUserMessage: hasContent ? content : undefined, scheduleTimezone: typeof req.body?.timezone === "string" ? req.body.timezone : undefined, locationLabel: typeof req.body?.locationLabel === "string" && req.body.locationLabel.trim() ? req.body.locationLabel.trim().slice(0, 120) : undefined, onStarted: () => writeEvent({ type: "started" }), onEvent: event => writeEvent(event), onChunk: chunk => writeEvent({ choices: [{ delta: { content: chunk } }] }) }); res.write("data: [DONE]\n\n"); res.end(); trackBackgroundWork(autoTitleChatForUser(user.id, chatIdValue).catch(() => {})); } catch (error) { const errorLog = fullChatErrorLog(error); console.error("Chat stream endpoint error", errorLog); if (!res.headersSent) res.status(500).json({ error: errorLog }); else { writeEvent({ type: "error", error: errorLog }); res.write("data: [DONE]\n\n"); res.end(); } } });

/**
 * Telegram delivers webhook updates one at a time and only sends the next
 * after the previous one is acknowledged. Acknowledging instantly (and
 * processing the update in the background) keeps the delivery queue open, so
 * /stop reaches the server immediately even while an agent run is in flight.
 */
type WebhookSink = { status: (code: number) => { json: (body: unknown) => void } };
const backgroundWebhookSink = (): WebhookSink => { const json = () => {}; return { status: () => ({ json }) }; };

type TelegramUpdateTiming = {
  /** When the webhook request arrived (epoch ms). The agent-run deadline is
   * anchored to this, not to when the run happens to start, so pre-run work
   * (upload download, voice transcription) can never push the closing reply
   * past the Vercel maxDuration that kills the background task. */
  requestStartedAtMs?: number;
};
/**
 * Handles one Telegram webhook update for the bot identified by `token`:
 * claims the update id (duplicates - including webhook retries after a
 * transient database failure - are skipped), answers commands and link
 * messages directly, and hands agent work to executeTelegramAgentRun.
 * `res` is acknowledged immediately; agent work runs in the background.
 */
async function handleTelegramUpdate(token: string, req: express.Request, res: WebhookSink, timing: TelegramUpdateTiming = {}): Promise<void> { const requestStartedAtMs = timing.requestStartedAtMs ?? Date.now(); try { const update = req.body; const updateId = Number(update?.update_id); if (Number.isInteger(updateId) && updateId > 0) { const firstDelivery = await claimTelegramUpdate(updateId).catch(() => false); if (!firstDelivery) { res.status(200).json({ ok: true, skipped: "duplicate-update" }); return; } } const callback = update.callback_query; if (callback?.data && callback?.message?.chat?.id !== undefined) { const callbackChatId = String(callback.message.chat.id); const ownerId = await findWorkspaceOwnerByTelegramToken(token, callbackChatId); if (!ownerId) { await answerTelegramCallbackQuery(token, String(callback.id), "This Telegram chat is not linked to Nova."); res.status(200).json({ ok: true, skipped: "unlinked-callback" }); return; } if (await isUserBanned(ownerId)) { await answerTelegramCallbackQuery(token, String(callback.id), "This Nova account has been suspended."); res.status(200).json({ ok: true, skipped: "banned-callback" }); return; } await answerTelegramCallbackQuery(token, String(callback.id)); res.status(200).json({ ok: true, skipped: "unknown-callback" }); return; }
  const message = update.message ?? update.channel_post; const uploaded = message ? telegramUploadFromMessage(message as Record<string, unknown>) : undefined; const messageText = typeof message?.text === "string" ? message.text : typeof message?.caption === "string" ? message.caption : ""; if (!messageText.trim() && !uploaded) { res.status(200).json({ ok: true, skipped: "no-text" }); return; } const chatId = String(message.chat.id); const text = (messageText.trim() || (uploaded ? `Uploaded ${uploaded.fileName ?? uploaded.mimeType ?? uploaded.kind}` : "")).trim(); if (!text) { res.status(200).json({ ok: true, skipped: "empty-text" }); return; } const ownerId = await findWorkspaceOwnerByTelegramToken(token, chatId); if (!ownerId) { const isDefaultBot = Boolean(ENV.defaultTelegramBotToken && token === ENV.defaultTelegramBotToken); if (isDefaultBot) { const linkUrl = NOVA_WEB_APP_URL; const linkMatch = text.match(/nova_app_link[ _-]*([0-9a-fA-F]{6,64})/); if (linkMatch) { const linkedOwner = await findWorkspaceOwnerByTelegramLinkCode(linkMatch[1]); if (linkedOwner && await isUserBanned(linkedOwner)) { await sendTelegramMessage(token, chatId, "This Nova account has been suspended by an administrator."); res.status(200).json({ ok: true, skipped: "banned-link" }); return; } if (linkedOwner) { await updateTelegramChatForUser(linkedOwner, chatId); try { await sendTelegramMessage(token, chatId, "✅ This chat is now linked to your Nova workspace. Send me a message to get started."); } catch {} res.status(200).json({ ok: true, replied: "linked" }); } else { await sendTelegramMessage(token, chatId, "That link code doesn't match any Nova workspace. Open Nova, tap Connect Telegram for a fresh link, and send that message again."); res.status(200).json({ ok: true, skipped: "bad-link-code" }); } return; } await sendTelegramMessage(token, chatId, `This Telegram chat is not yet linked to a Nova workspace. Open ${linkUrl}/app/settings and tap Connect Telegram - it opens this chat with a secure link message. Send that message and this chat links automatically.`); res.status(200).json({ ok: true, skipped: "unlinked-shared-bot" }); } else { res.status(404).json({ error: "bot-not-configured", debug: { isDefaultTok: ENV.defaultTelegramBotToken.length, tokenEq: token === ENV.defaultTelegramBotToken } }); } return; } if (await isUserBanned(ownerId)) { try { await sendTelegramMessage(token, chatId, "This Nova account has been suspended by an administrator."); } catch {} res.status(200).json({ ok: true, skipped: "banned" }); return; } const isAppLink = text.toLowerCase().includes("nova_app_link"); if (isAppLink) trackBackgroundWork(updateTelegramChatForUser(ownerId, chatId).catch(() => {})); else { const current = await getTelegramCredentialsForUser(ownerId).catch(() => undefined); if (!current?.chatId || current.chatId === chatId) trackBackgroundWork(updateTelegramChatForUser(ownerId, chatId).catch(() => {})); }
  if (text === "/start" || text.toLowerCase() === "start" || text.toLowerCase().startsWith("/start ")) { const startMessage = "👋 Welcome to Nova Cloud Computer!\n\n" + "I'm your AI assistant inside this workspace. You can ask me to:\n" + "• Create, rename, move, or delete files\n" + "• Run a VM or sandbox when you ask\n" + "• Send Telegram messages on your behalf\n" + "• Create, list, edit and delete your automations\n" + "• Deep-plan a task before touching anything with /ultraplan <task>\n\n" + (isAppLink ? "✅ This chat is now linked to your Nova workspace. Just send me a message to get started." : "Just send me a message to get started."); await sendTelegramMessage(token, chatId, startMessage); res.status(200).json({ ok: true, replied: "start", linked: isAppLink }); return; } if (text === "/new") { const chat = await createChatForUser(ownerId, "Telegram Chat"); if (!chat) { res.status(500).json({ error: "chat-create-failed" }); return; } trackBackgroundWork(pruneChatsIfNeeded(ownerId).catch(() => {})); await sendTelegramMessage(token, chatId, `New chat created (ID: ${chat.id}). Ask me anything!`); res.status(200).json({ ok: true }); return; } if (text === "/stop" || text.toLowerCase() === "stop") { const vmCancelled = await cancelActiveAgentVmRunsForUser(ownerId); const queueCancelled = await cancelWaitingInferenceQueueItemsForUser(ownerId).catch(() => 0); await requestAgentStopForUser(ownerId); const vmLine = vmCancelled ? `\n• Cancelled ${vmCancelled} VM task${vmCancelled === 1 ? "" : "s"}.` : ""; const queueLine = queueCancelled ? `\n• Removed ${queueCancelled} message${queueCancelled === 1 ? "" : "s"} from the peak-hours queue.` : ""; await sendTelegramMessage(token, chatId, `⏹️ Stopping all running agent processes.\n• In-flight agent replies stop almost immediately.${vmLine}${queueLine}`); res.status(200).json({ ok: true, replied: "stop" }); return; } let agentText = text; let uploadContext = ""; let imageAttachment; if (uploaded) { try { const payload = await downloadTelegramUpload(token, uploaded); const saved = await createWorkspaceFileForUser(ownerId, { ...payload, folderId: await uploadsFolderId(ownerId) }); if (!saved) throw new Error("the workspace could not store that file"); const isDataUri = payload.content.startsWith("data:"); const isSpeechUpload = uploaded.kind === "voice" || uploaded.kind === "audio" || uploaded.kind === "video_note" || payload.mimeType.startsWith("audio/"); if (isDataUri && isSpeechUpload) { const speechNoun = uploaded.kind === "voice" ? "voice message" : uploaded.kind === "video_note" ? "video note" : "audio file"; const speechLabel = uploaded.kind === "voice" ? "voice" : "audio"; try { const voiceMatch = /^data:([^;]+);base64,([\s\S]*)$/.exec(payload.content); if (!voiceMatch) throw new Error("the speech audio could not be decoded"); const transcript = await transcribeAudio(Buffer.from(voiceMatch[2], "base64"), speechUploadMime(payload.mimeType, saved.name), saved.name); if (transcript) { agentText = transcript; uploadContext = `\n\n\u{1F3A4} (This turn was a Telegram ${speechNoun} - transcribed to: "${transcript}". Act on it exactly as if the user typed it.)`; } else { uploadContext = `\n\n\u{1F3A4} (The user sent a ${speechNoun} ("${saved.name}", saved as file id ${saved.id}), but ${speechLabel} transcription is not configured on this workspace - tell the user transcription is not set up yet and ask them to type their request instead.)`; } } catch (error) { uploadContext = `\n\n\u{1F3A4} (The user sent a ${speechNoun} ("${saved.name}", saved as file id ${saved.id}), but transcribing it failed - tell them transcription hit an error and ask them to type their request instead.)`; } } else if (isDataUri && payload.mimeType.startsWith("image/")) { imageAttachment = payload.content; uploadContext = `\n\n📎 (Attachment: the user uploaded "${saved.name}" (${payload.mimeType}) over Telegram, saved in their workspace as file id ${saved.id}. The image is attached to this message - you can see it directly. Acknowledge it briefly and work with it as the conversation requires.)`; } else if (isDataUri) { uploadContext = `\n\n📎 (Attachment: the user uploaded "${saved.name}" (${payload.mimeType}) over Telegram, saved in their workspace as file id ${saved.id} with its bytes stored as a base64 data URI. To read its contents, run a short Python task with run_vm_task that decodes the data URI and parses the format - for example pypdf for PDFs.)`; } else { uploadContext = `\n\n📎 (Attachment: the user uploaded "${saved.name}" (${payload.mimeType}) over Telegram, saved in their workspace as file id ${saved.id}. Read its contents with read_file and work with it as the conversation requires.)`; } } catch (error) { uploadContext = `\n\n⚠️ (The user tried to upload a file, but saving it to the workspace failed - tell them that happened and suggest sending it again.)`; } } const chatId_num = await getOrCreateLatestTelegramChat(ownerId); trackBackgroundWork(pruneChatsIfNeeded(ownerId).catch(() => {}));  try { const telegramActivation = await activatePriorityWindowForUser(ownerId).catch(() => ({ priority: false, justActivated: false, expiresAt: null as Date | null })); if (telegramActivation.justActivated) { try { await sendTelegramMessage(token, chatId, priorityActiveMessage()); } catch {} } if (shouldQueue()) { const item = await enqueueInferenceQueueItem({ ownerId, channel: "telegram", chatId: chatId_num, content: agentText, payload: { uploadContext, ...(imageAttachment ? { images: [imageAttachment] } : {}), notifyChatId: chatId, scheduleUserMessage: agentText } }); const position = await getInferenceQueuePosition(item.id); try { await sendTelegramMessage(token, chatId, queuePositionMessage(position)); } catch {} kickPeakQueue(); } else { await executeTelegramAgentRun({ ownerId, chatId: chatId_num, token, telegramChatId: chatId, agentText, uploadContext, imageAttachments: imageAttachment ? [imageAttachment] : undefined, scheduleUserMessage: agentText, requestStartedAtMs }); } } catch (error) { console.error("[Telegram webhook] run dispatch failed", error); } res.status(200).json({ ok: true }); return; } catch (error) { console.error("[Telegram webhook] failed", error); res.status(500).json({ error: "webhook-failed" }); return; } }
/**
 * Continuation endpoint for segmented agent runs. When a run segment runs out
 * of its serverless budget with work remaining, the finishing invocation
 * self-invokes this endpoint with an HMAC signature; the fresh invocation
 * claims the next segment atomically (one winner per awaiting_continue row,
 * with no segment cap) and executes it with a new 300s budget.
 */
app.post("/api/agent/continue", async (req, res) => {
  const secret = ENV.agentContinueSecret;
  if (!secret) return res.status(404).json({ error: "continuations-disabled" });
  // The signature covers the exact raw JSON body, so a payload cannot be
  // edited without invalidating the HMAC.
  const raw = JSON.stringify(req.body ?? {});
  if (
    !verifySelfCallSignature({
      secret,
      rawBody: raw,
      header: req.headers[NOVA_SIGNATURE_HEADER],
    })
  )
    return res.status(401).json({ error: "bad-signature" });
  const runId = Number(req.body?.runId);
  const segment = Number(req.body?.segment);
  if (!Number.isInteger(runId) || runId <= 0 || !Number.isInteger(segment) || segment < 0) return res.status(400).json({ error: "bad-payload" });
  // An editor task still owning this chat (beating, checkpointed between
  // slices, or stale awaiting its next slice) must finish first: starting
  // the continuation segment beside it would run two agents on the same
  // workspace in parallel. Refuse the claim - the row stays
  // awaiting_continue and the recovery sweep re-dispatches this segment
  // once the editor row closes. Best-effort: any lookup failure falls
  // through to the claim below rather than stalling continuations.
  try {
    const runRow = await getAgentRunById(runId);
    if (runRow?.chatId && await hasOpenEditorProcessForChat(runRow.chatId, 0)) return res.status(409).json({ error: "editor-running" });
  } catch {}
  let claim: Awaited<ReturnType<typeof claimAgentRunContinuation>>;
  try {
    claim = await claimAgentRunContinuation(runId, segment);
  } catch (error) {
    console.error("[Agent continue] claim failed", error);
    return res.status(500).json({ error: "claim-failed" });
  }
  if (!claim) return res.status(409).json({ error: "claim-failed" });
  // Ack immediately: the segment runs inside this invocation's waitUntil
  // window, which keeps the full 300s budget for the agent work.
  res.status(202).json({ ok: true, runId: claim.runId, segment: claim.segment });
  // The claimed run's channel decides how the segment executes: a Telegram
  // run pushes its reply out over the bot API, while a web run just lets
  // runWorkspaceAgent persist the reply (the client polls chat messages).
  const segmentWork: Promise<unknown> = claim.channel === "web"
    ? executeWebAgentRun({ ownerId: claim.ownerId, chatId: claim.chatId, content: CONTINUATION_PROMPT, requestStartedAtMs: Date.now(), continuation: { runId: claim.runId, segment: claim.segment } })
    : executeTelegramAgentRun({ ownerId: claim.ownerId, chatId: claim.chatId, token: claim.token!, telegramChatId: claim.telegramChatId!, agentText: CONTINUATION_PROMPT, requestStartedAtMs: Date.now(), continuation: { runId: claim.runId, segment: claim.segment } });
  trackBackgroundWork(segmentWork.catch(error => console.error("[Agent continue] segment failed", error)));
});

/**
 * Resume endpoint for durable running processes. When the platform kills an invocation mid-process (an agent-run segment,
 * an autonomous editor task), its row stays behind in `running_processes` with a stopped heartbeat; a sweep signs a
 * self-call here, this endpoint claims the row atomically (one winner per row, one attempt charged), and the resume runs
 * inside this invocation's waitUntil window with a fresh serverless budget - so an interrupted editor task keeps working
 * without the main agent recalling it.
 */
app.post("/api/agent/process/resume", async (req, res) => {
  const secret = ENV.agentContinueSecret;
  if (!secret) return res.status(404).json({ error: "process-resume-disabled" });
  // The signature covers the exact raw JSON body, so a payload cannot be edited without invalidating the HMAC.
  const raw = JSON.stringify(req.body ?? {});
  if (
    !verifySelfCallSignature({
      secret,
      rawBody: raw,
      header: req.headers[NOVA_SIGNATURE_HEADER],
    })
  )
    return res.status(401).json({ error: "bad-signature" });
  const processId = Number(req.body?.processId);
  if (!Number.isInteger(processId) || processId <= 0) return res.status(400).json({ error: "bad-payload" });
  // The claim is the whole race decision: several sweeps may ask at once, but only one heartbeat bump wins, and only
  // while the row is genuinely stale and still has resume attempts left.
  let claim: RunningProcess | undefined;
  try {
    claim = await claimRunningProcess(processId, new Date(Date.now() - PROCESS_STALE_AFTER_MS), MAX_PROCESS_RESUME_ATTEMPTS);
  } catch (error) {
    console.error("[Process resume] claim failed", error);
    return res.status(500).json({ error: "claim-failed" });
  }
  if (!claim) return res.status(409).json({ error: "claim-failed" });
  // Ack immediately: the resume runs inside this invocation's waitUntil window, which keeps the full serverless budget
  // for the recovered work.
  res.status(202).json({ ok: true, processId: claim.id, kind: claim.kind });
  trackBackgroundWork(resumeRunningProcess(claim).catch(error => console.error("[Process resume] resume failed", error)));
});

/**
 * Self-invoked endpoint that serves the next deferred peak-hours request. The
 * same HMAC scheme as /api/agent/continue lets a fresh invocation trust the
 * caller without exposing the endpoint: the enqueuing request (or the previous
 * worker invocation) signs an empty body and this invocation claims and runs
 * exactly one item.
 */
app.post("/api/agent/queue/advance", async (req, res) => {
  const secret = ENV.agentContinueSecret;
  if (!secret) return res.status(404).json({ error: "queue-disabled" });
  const raw = JSON.stringify(req.body ?? {});
  if (
    !verifySelfCallSignature({
      secret,
      rawBody: raw,
      header: req.headers[NOVA_SIGNATURE_HEADER],
    })
  )
    return res.status(401).json({ error: "bad-signature" });
  // Ack immediately: the item runs inside this invocation's waitUntil window,
  // which keeps the full serverless budget for the deferred request.
  res.status(202).json({ ok: true });
  trackBackgroundWork(advancePeakQueue().catch(error => console.error("[Peak queue] advance failed", error)));
});

app.post("/api/telegram/webhook/default", (req, res) => { const token = ENV.defaultTelegramBotToken; if (!token) return res.status(404).json({ error: "bot-not-configured" }); const requestStartedAtMs = Date.now(); res.status(200).json({ ok: true, accepted: true }); trackBackgroundWork(handleTelegramUpdate(token, req, backgroundWebhookSink(), { requestStartedAtMs }).catch(error => console.error("[Telegram webhook] background processing failed", error))); });
app.post("/api/telegram/webhook/:token", (req, res) => { const token = req.params.token; if (!token) return res.status(400).json({ error: "missing-token" }); const requestStartedAtMs = Date.now(); res.status(200).json({ ok: true, accepted: true }); trackBackgroundWork(handleTelegramUpdate(token, req, backgroundWebhookSink(), { requestStartedAtMs }).catch(error => console.error("[Telegram webhook] background processing failed", error))); });



/**
 * Liveness plus a cheap database probe. The status code stays 200 whenever the
 * process itself is serving so deploy/CI readiness checks keep their contract;
 * `database.ok` reports whether the pool could reach Postgres. Errors are
 * throttled in logs and omitted from the public response.
 */
app.get("/api/health", async (_req: express.Request, res: express.Response) => {
  const database = await pingDatabase(HEALTH_DATABASE_PROBE_TIMEOUT_MS);
  // Serverless instances have no long-lived loop: let request traffic drive
  // chain-sync ticks (throttled inside kickChainSync) so fallbacks stay
  // current even when this process only lives for one request.
  if (database.ok) kickChainSync();
  if (
    !database.ok &&
    Date.now() - lastHealthDatabaseWarningAt >= HEALTH_DATABASE_WARNING_INTERVAL_MS
  ) {
    lastHealthDatabaseWarningAt = Date.now();
    console.error("[Health] Database probe failed", database.error ?? "unknown error");
  }
  return res.status(200).json({
    ok: true,
    service: "nova",
    database: {
      ok: database.ok,
      latencyMs: database.latencyMs,
      ...(database.backend ? { backend: database.backend } : {}),
    },
  });
});
app.get("/api/status", async (req: express.Request, res: express.Response) => { try { const user = await authenticatedUser(req, res); if (!user) return; return res.json(await collectServiceStatus(user.id)); } catch (error) { if (error instanceof HttpError) return res.status(error.statusCode).json({ error: error.message }); console.error("Status endpoint error", error); return res.status(500).json({ error: "Could not collect service status." }); } });

/**
 * Text-to-speech for the browser's Read aloud button, used whenever the
 * browser's own speechSynthesis engine has no voice to speak with. The client
 * asks here instead of calling the free provider itself because the response is
 * not CORS-enabled and requester IPs get rate limited, so a browser-direct call
 * would fail on both counts.
 *
 * Sessions are required: the endpoint only ever speaks text the caller already
 * sent in, so it is a convenience proxy for signed-in users, not an open relay.
 * Returns one playable MP3.
 */
app.get("/api/speech", async (req: express.Request, res: express.Response) => {
  try {
    const user = await authenticatedUser(req, res);
    if (!user) return;
    const text = typeof req.query.text === "string" ? req.query.text : "";
    if (!text.trim()) return res.status(400).json({ error: "There is nothing to read aloud." });
    if (text.length > MAX_SPEECH_REQUEST_CHARS) return res.status(400).json({ error: "That message is too long to read aloud." });
    const audio = await synthesizeSpeech({
      text,
      language: typeof req.query.lang === "string" ? req.query.lang : null,
    });
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Length", String(audio.length));
    return res.status(200).send(audio);
  } catch (error) {
    // A cleared upstream timeout or a dead connection surfaces as an abort,
    // which reads as a failure to synthesise rather than a server fault.
    console.error("Speech synthesis endpoint error", error);
    if (!res.headersSent) return res.status(502).json({ error: "Nova could not read that message aloud." });
    return res.end();
  }
});
