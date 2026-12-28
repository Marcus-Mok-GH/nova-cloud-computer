import {
  CONTINUATION_PROMPT,
  LEGACY_AI_UNAVAILABLE_PREFIX,
  AI_UNAVAILABLE_PREFIX,
  NOVA_PUBLIC_APP_URL,
} from "@shared/const";
import { errorMessage } from "@shared/_core/errors";
import { retryUntilAccepted } from "@shared/timing";
import { ENV } from "./_core/env";
import { NOVA_SIGNATURE_HEADER, signSelfCallBody } from "./selfCall";
import { AiGatewayClientError } from "./aiGateway";
import {
  startAgentRunForUser,
  finishAgentRunForUser,
  holdAgentRunForContinue,
  appendChatMessageForUser,
  hasOpenEditorProcessForChat,
} from "./db";
import {
  autoTitleChatForUser,
  runWorkspaceAgent,
  MAX_RUN_BUDGET_MS,
} from "./workspace/workspaceAgent";
import { getAgentChatRoute } from "./agents";
import { modelFailureDetail } from "./modelFailureDetail";
import { runTeamChatTurns } from "./agentChats";
import { sendChatAction, sendTelegramMessage } from "./telegram";
import { trackBackgroundWork } from "./backgroundWork";
import {
  trackAgentRunProcess,
  type RunningProcessHandle,
} from "./runningProcesses";

/**
 * The web app that renders each chat's full tool-activity replay. Aliased to
 * the shared origin so Telegram deep links cannot drift from the rest of the
 * product when the deployment domain changes.
 */
export const NOVA_WEB_APP_URL = NOVA_PUBLIC_APP_URL;
export const TELEGRAM_MESSAGE_LIMIT = 4096;
export const VIEW_RUN_BUTTON_TEXT = "\u{1FA90} View this run in Nova";
/**
 * When a segment ends before the work is finished (its execution budget ran
 * out or it hit a transient service error), the continuation prompt lets the
 * next segment resume the same chat history. Re-exported from the shared
 * contract so server code and tests keep importing it from here.
 */
export { CONTINUATION_PROMPT };
/** Sent only when an out-of-budget segment cannot chain its automatic continuation: the user must then resume manually. */
export const CONTINUATION_SCHEDULE_FAILED_MESSAGE =
  'I ran out of time on that task and could not schedule the automatic continuation, so it stopped here. Send "continue" and I will pick up exactly where I left off.';
/** Closing note when an out-of-budget segment chained successfully but the model-written status could not be produced. */
export const STILL_WORKING_MESSAGE =
  "⏳ Still working - the task continues automatically and the next update follows shortly.";
/** Closing note when a segment hit a transient upstream error mid-task but the chain rescued it. */
export const TRANSIENT_ERROR_CONTINUING_MESSAGE =
  "⚠️ Nova hit a temporary service error mid-task. The work already done is safe - the task continues automatically in a few seconds.";
/** How many times the continuation self-call is attempted before giving up and telling the user to resume manually. */
const CONTINUATION_SCHEDULE_ATTEMPTS = 3;
/** Pause between continuation scheduling attempts. */
const CONTINUATION_RETRY_DELAY_MS = 1_500;
/**
 * A segment only earns an error rescue when it already did real work: a
 * failure that strikes this early means the service is hard down (or the
 * error is permanent), and chaining would only burn another invocation to
 * fail the same way, so the run fails outright as before.
 */
const RESCUABLE_SEGMENT_MIN_MS = 120_000;

/**
 * Errors worth rescuing with a fresh continuation segment: transient
 * upstream failures a retry can plausibly clear. Configuration problems, a
 * spent allowance or daily credits, and bad requests are permanent for this
 * deployment - a chained segment would fail identically, so they are not
 * rescued. Unknown errors are treated as permanent for the same reason.
 */
export function isTransientRunError(error: unknown): boolean {
  if (error instanceof AiGatewayClientError) {
    return (
      error.kind === "unavailable" ||
      error.kind === "rate_limit" ||
      error.kind === "invalid_response"
    );
  }
  if (error instanceof Error && error.name === "AbortError") return true;
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /timeout|timed out|abort|network|fetch failed|econnreset|econnrefused|eai_again|enotfound|socket hang up|502|503|504|overload|stall|temporarily unavailable|service unavailable/i.test(
    message
  );
}

/**
 * Holds a live run row for its next segment, then schedules the automatic
 * continuation. One helper so the budget close and the error rescue share
 * exactly the same chain mechanics; returns false whenever the row cannot
 * be held or the continuation cannot be scheduled.
 *
 * When an editor task is still open in this chat (the segment ended because
 * the editor paused at its slice deadline, checkpointed and resumable), the
 * continuation must NOT be scheduled yet: it would run in parallel with the
 * editor's next slice on the same workspace. The run stays
 * `awaiting_continue`, the caller detaches (rather than finishes) its
 * durable process row, and the recovery sweep schedules the continuation
 * once the editor row closes. Returns "deferred" for that case.
 *
 * Deferring is only safe when the caller holds that durable process row
 * (`canDefer`): the sweep recovers solely from `running_processes` rows, so
 * a deferral without one would strand the run in `awaiting_continue` with
 * no recovery owner. Without a handle the editor-running refusal degrades
 * to the honest scheduling-failure outcome instead. A failed editor lookup
 * likewise defers only when a handle exists (the sweep re-checks ownership
 * before resuming); otherwise the scheduling attempt's own endpoint guard
 * makes the final call.
 */
type ContinuationHold = "scheduled" | "deferred" | false;

async function holdAndScheduleContinuation(
  ownerId: number,
  runId: number,
  segment: number,
  chatId?: string,
  canDefer = false
): Promise<ContinuationHold> {
  const held = await holdAgentRunForContinue(ownerId, runId).catch(
    () => undefined
  );
  if (!held) return false;
  const schedule = async (): Promise<ContinuationHold> => {
    const outcome = await scheduleContinuation(runId, segment).catch(
      () => false as const
    );
    if (outcome === "scheduled") return "scheduled";
    if (outcome === "deferred") return canDefer ? "deferred" : false;
    return false;
  };
  if (chatId) {
    let editorOpen: boolean;
    try {
      editorOpen = await hasOpenEditorProcessForChat(chatId, 0);
    } catch {
      editorOpen = canDefer;
    }
    if (editorOpen) return canDefer ? "deferred" : schedule();
  }
  return schedule();
}

export interface ExecuteTelegramRunInput {
  ownerId: number;
  /** The workspace chat the run belongs to. */
  chatId: string;
  token: string;
  /** The Telegram chat id replies are delivered to. */
  telegramChatId: string;
  /** The clean user text, used for the model-written work-started ack. */
  agentText: string;
  /** Attachment context appended to the agent's turn but hidden from the ack. */
  uploadContext?: string;
  imageAttachments?: string[];
  /**
   * Exact clean Telegram user message, supplied only for fresh (non-
   * continuation) runs so the guarded automation tools can verify the
   * model's request argument and resolve a pending clarification.
   */
  scheduleUserMessage?: string;
  requestStartedAtMs: number;
  /** Continuation segments pass the claimed ledger row; fresh runs omit it. */
  continuation?: { runId: number; segment: number };
}

export interface ExecuteTelegramRunResult {
  delivered: boolean;
  reply: string;
  runId?: number;
}

/**
 * Runs one agent segment for a Telegram-triggered conversation and delivers
 * the final reply. Extracted from the webhook so a future continuation
 * endpoint can resume segmented runs through exactly the same path, while
 * the agent_runs ledger records the outcome for run listing.
 */
export async function executeTelegramAgentRun(
  input: ExecuteTelegramRunInput
): Promise<ExecuteTelegramRunResult> {
  const {
    ownerId,
    chatId,
    token,
    telegramChatId,
    agentText,
    uploadContext,
    imageAttachments,
    requestStartedAtMs,
    continuation,
  } = input;
  const deadlineAtMs = requestStartedAtMs + MAX_RUN_BUDGET_MS;
  const isContinuation = Boolean(continuation);
  // Whether this segment may chain into an automatic continuation. Known
  // before the run starts so the deadline closing status can be written as
  // a passive progress note (not "send continue") whenever the chain will
  // carry the work on by itself.
  const canChain = Boolean(ENV.agentContinueSecret);
  // The ledger is best-effort: a database hiccup must never block the reply.
  const run = continuation
    ? { id: continuation.runId, segment: continuation.segment }
    : await startAgentRunForUser(ownerId, {
        chatId,
        notifyChatId: telegramChatId,
      }).catch(() => undefined);
  // Durable ledger: the segment registers BEFORE it starts working, so a
  // platform kill mid-segment leaves a running-process row behind and the
  // reaper resumes the run automatically instead of the work being lost.
  const processHandle = run
    ? await trackAgentRunProcess({
        ownerId,
        chatId,
        runId: run.id,
        segment: run.segment,
        chainable: canChain,
      }).catch(() => undefined)
    : undefined;
  let processStatus: "completed" | "failed" = "completed";
  // Set when the continuation deferred to a still-open editor task: the
  // durable segment row is detached (left running) so the recovery sweep
  // chains the continuation after the editor finishes.
  let deferredToEditor = false;
  let streamedText = "";
  /* No "Thinking..." placeholder: a placeholder became a permanent orphan bubble whenever its final edit failed, and streaming edits collided with Telegram's per-second edit limit during long runs. A typing action refreshed until the reply lands keeps the chat clean. */
  const typingTimer = setInterval(() => {
    void sendChatAction(token, telegramChatId, "typing").catch(() => {});
  }, 4500);
  try {
    await sendChatAction(token, telegramChatId, "typing");
    const result = await runWorkspaceAgent(
      ownerId,
      chatId,
      agentText + (uploadContext ?? ""),
      {
        channel: "telegram",
        // Fresh Telegram turns persist the clean message (not the model turn
        // with attachment context appended) so the clarification matcher and
        // the web UI bubble both see exactly what the user typed.
        ...(!isContinuation
          ? {
              persistedUserMessage: agentText,
              scheduleUserMessage: input.scheduleUserMessage ?? agentText,
            }
          : {}),
        imageAttachments,
        deadlineAtMs,
        continuationPlanned: canChain && run !== undefined,
        onChunk: async (chunk: string) => {
          streamedText += chunk;
        },
      }
    );
    const rawReply = String(
      result.message?.content ??
        streamedText ??
        "I'm ready to help with this workspace."
    ).trim();
    // The failure marker is an internal detection hook for the web UI;
    // Telegram users get the notice without it (legacy markers included).
    const reply = rawReply.startsWith(AI_UNAVAILABLE_PREFIX)
      ? rawReply.slice(AI_UNAVAILABLE_PREFIX.length)
      : rawReply.startsWith(LEGACY_AI_UNAVAILABLE_PREFIX)
        ? rawReply.slice(LEGACY_AI_UNAVAILABLE_PREFIX.length)
        : rawReply;
    // Chain the continuation BEFORE delivering anything: scheduling is the
    // survival-critical step (it must fit inside the remaining runtime
    // budget), and a Telegram delivery hiccup must never kill the task -
    // the next segment delivers the eventual final result itself. An
    // out-of-budget reply is a progress note, not the task's answer.
    const outOfBudget = Boolean(result.outOfBudget) && canChain;
    const hold = run
      ? outOfBudget
        ? await holdAndScheduleContinuation(
            ownerId,
            run.id,
            run.segment,
            chatId,
            processHandle !== undefined
          )
        : false
      : false;
    const chained = hold !== false;
    if (hold === "deferred") deferredToEditor = true;
    if (!reply && !chained) {
      // No canned "Nova could not finish that reply" notice here: the run
      // deliberately posts nothing when it produces no text (see the empty
      // reply handling in runWorkspaceAgent), and a canned failure line only
      // repeated what the user already knew. The ledger still records the
      // run as failed so the gap is diagnosable.
      if (run)
        await finishAgentRunForUser(
          ownerId,
          run.id,
          "failed",
          "the run produced an empty reply"
        ).catch(() => {});
      return { delivered: false, reply: "", runId: run?.id };
    }
    // The model-written deadline status could not be produced (the gateway
    // stayed silent) but the chain is alive: keep the user oriented with a
    // brief canned note instead of an empty turn.
    if (!reply && chained) {
      await sendTelegramMessage(
        token,
        telegramChatId,
        STILL_WORKING_MESSAGE
      ).catch(() => {});
    }
    let delivered = false;
    if (reply) {
      const replyChunks = Math.max(
        1,
        Math.ceil(reply.length / TELEGRAM_MESSAGE_LIMIT)
      );
      for (let chunk = 0; chunk < replyChunks; chunk++) {
        const offset = chunk * TELEGRAM_MESSAGE_LIMIT;
        try {
          await sendTelegramMessage(
            token,
            telegramChatId,
            reply.slice(offset, offset + TELEGRAM_MESSAGE_LIMIT),
            fetch,
            chunk === replyChunks - 1
              ? {
                  inlineKeyboard: [
                    [
                      {
                        text: VIEW_RUN_BUTTON_TEXT,
                        url: `${NOVA_WEB_APP_URL}/app?chatId=${chatId}`,
                      },
                    ],
                  ],
                }
              : undefined
          );
          delivered = true;
        } catch {
          break;
        }
      }
      if (!delivered)
        await sendTelegramMessage(
          token,
          telegramChatId,
          "Nova could not deliver that reply to Telegram. Please try again shortly."
        ).catch(() => {});
    }
    if (run) {
      if (chained) {
        // The claimed next segment owns the ledger row now; it closes the run
        // when the task finishes. Nothing else to do here.
      } else if (outOfBudget) {
        // The deadline status the user received said the work continues
        // automatically, so the user must be told when that turns out not to
        // be true - the chain could not be scheduled after all.
        await finishAgentRunForUser(ownerId, run.id, "completed").catch(
          () => {}
        );
        await sendTelegramMessage(
          token,
          telegramChatId,
          CONTINUATION_SCHEDULE_FAILED_MESSAGE
        ).catch(() => {});
      } else {
        await finishAgentRunForUser(
          ownerId,
          run.id,
          delivered ? "completed" : "failed",
          delivered ? undefined : "Telegram delivery failed"
        ).catch(() => {});
      }
    }
    if (delivered && !isContinuation)
      trackBackgroundWork(
        autoTitleChatForUser(ownerId, chatId).catch(() => {})
      );
    return { delivered, reply, runId: run?.id };
  } catch (error) {
    console.error("[Telegram run] agent run failed", error);
    // A transient upstream failure must not throw away the work this
    // segment already did: hold the ledger row and chain a fresh segment
    // that resumes where this one broke off. Only failures that are
    // permanent for this deployment (bad configuration, spent allowance)
    // or that strike almost immediately (the service is hard down) fail
    // outright as before.
    if (
      run &&
      canChain &&
      Date.now() - requestStartedAtMs >= RESCUABLE_SEGMENT_MIN_MS &&
      isTransientRunError(error)
    ) {
      const rescued = await holdAndScheduleContinuation(
        ownerId,
        run.id,
        run.segment,
        chatId,
        processHandle !== undefined
      );
      if (rescued) {
        if (rescued === "deferred") deferredToEditor = true;
        await sendTelegramMessage(
          token,
          telegramChatId,
          TRANSIENT_ERROR_CONTINUING_MESSAGE
        ).catch(() => {});
        return { delivered: false, reply: streamedText, runId: run.id };
      }
    }
    // The segment is over for good: the durable row closes with it (a killed
    // invocation never reaches this line, and its row is what the reaper
    // later resumes).
    processStatus = "failed";
    // The raw error (provider, database, or sandbox internals) stays in the
    // server log above and in the run ledger below; the Telegram user only
    // ever gets this fixed, generic notice. A model failure is the exception:
    // its own error text (credential-redacted and length-capped) is the one
    // clue the user can act on, so it is sent instead - matching what the web
    // chat shows for the same failure. Deployment-internal kinds keep the
    // generic notice.
    const detail = errorMessage(error);
    // "nova-pro" is the built-in model's public name: the agent's own catch
    // labels a BYOK run's provider correctly and handles every model failure
    // this safety net could reach, so only built-in failures are quoted here.
    const modelDetail = modelFailureDetail(error, "", "nova-pro").trim();
    await sendTelegramMessage(
      token,
      telegramChatId,
      modelDetail
        ? `\u26A0\uFE0F Nova hit an error handling that message.${modelDetail}`
        : "\u26A0\uFE0F Nova hit an unexpected error handling that message. Please try again shortly."
    ).catch(() => {});
    if (run)
      await finishAgentRunForUser(ownerId, run.id, "failed", detail).catch(
        () => {}
      );
    return { delivered: false, reply: streamedText, runId: run?.id };
  } finally {
    clearInterval(typingTimer);
    if (deferredToEditor) {
      // Continuation deferred to the open editor task: leave the segment
      // row running so the sweep chains the continuation after it closes.
      processHandle?.detach();
    } else {
      // Close the durable row for this segment; a killed invocation never
      // reaches this line, which is exactly how its row becomes resumable.
      await processHandle?.finish(processStatus);
    }
  }
}

export interface ExecuteWebAgentRunInput {
  ownerId: number;
  /** The workspace chat the run belongs to. */
  chatId: string;
  /** The clean user text for this segment (the original message, or the continuation prompt). */
  content: string;
  /** Optional clean ledger value when the model input must preserve exact user text. */
  persistedUserMessage?: string;
  /** Attachment context appended to the agent's turn but hidden from the chat bubble. */
  uploadContext?: string;
  imageAttachments?: string[];
  /** Explicit approval of the exact plan revision shown in the web UI. */
  planApprovalRevision?: string;
  /** Exact original user message, supplied only by a live authenticated web request. */
  scheduleUserMessage?: string;
  /** Browser IANA timezone; non-sensitive and safe to validate at execution. */
  scheduleTimezone?: string;
  /** Location label the user explicitly shared in Settings; absent = not shared. */
  locationLabel?: string;
  requestStartedAtMs: number;
  /** Baseline for stop requests made after queued admission or worker claim. */
  stopRequestedAfter?: Date;
  /** Continuation segments pass the claimed ledger row; fresh runs omit it. */
  continuation?: { runId: number; segment: number };
  onStarted?: () => void;
  onChunk?: (chunk: string) => void;
  onEvent?: (event: unknown) => void;
}

/**
 * Runs one agent segment for the Nova web app's own chat (the
 * `/api/chat/stream` endpoint and the `chats.send` mutation) and returns the
 * result unchanged, plus the run's ledger id. Unlike Telegram, a chained
 * continuation needs no external delivery step: runWorkspaceAgent already
 * persists its own reply into the chat, and the web client polls chat
 * messages every few seconds, so a continuation segment's reply surfaces
 * there automatically with no action from this function.
 */
export async function executeWebAgentRun(
  input: ExecuteWebAgentRunInput
): Promise<Awaited<ReturnType<typeof runWorkspaceAgent>> & { runId?: number }> {
  const {
    ownerId,
    chatId,
    content,
    uploadContext,
    imageAttachments,
    requestStartedAtMs,
    stopRequestedAfter: suppliedStopBaseline,
    continuation,
    onStarted,
    onChunk,
    onEvent,
  } = input;
  const deadlineAtMs = requestStartedAtMs + MAX_RUN_BUDGET_MS;
  const canChain = Boolean(ENV.agentContinueSecret);
  const run = continuation
    ? { id: continuation.runId, segment: continuation.segment }
    : await startAgentRunForUser(ownerId, { chatId, channel: "web" }).catch(
        () => undefined
      );
  const runCreatedAt =
    run && "createdAt" in run && run.createdAt instanceof Date
      ? run.createdAt
      : undefined;
  const stopRequestedAfter =
    suppliedStopBaseline ?? runCreatedAt ?? new Date(requestStartedAtMs);
  // Resolve routing before the try so the catch path can skip team auto-continue.
  const route = await getAgentChatRoute(ownerId, chatId).catch(
    () => ({ kind: "plain" }) as const
  );
  // Team chats must not auto-continue: a continuation re-invokes
  // executeWebAgentRun, which would re-run the full roster (and persist
  // CONTINUATION_PROMPT as a user message). Personal/plain chats chain as
  // before; teams ask the user to send "continue" instead.
  const mayChain = canChain && route.kind !== "team";
  // Durable ledger: the segment registers BEFORE it starts working, so a
  // platform kill mid-segment leaves a running-process row behind and the
  // reaper resumes the run automatically instead of the work being lost.
  const processHandle = run
    ? await trackAgentRunProcess({
        ownerId,
        chatId,
        runId: run.id,
        segment: run.segment,
        chainable: mayChain,
      }).catch(() => undefined)
    : undefined;
  let processStatus: "completed" | "failed" = "completed";
  // Continuation deferred to a still-open editor task (see the Telegram
  // path): detach the segment row instead of finishing it.
  let deferredToEditor = false;
  try {
    // Agent-aware routing, shared by every web entry point (chats.send, the
    // SSE stream, the peak queue, continuations): a personal-agent chat runs
    // one agent with its identity, a team chat gives each roster member a
    // turn, and everything else runs the default Nova assistant unchanged.
    const baseOptions = {
      channel: "web" as const,
      persistedUserMessage: input.persistedUserMessage,
      uploadContext,
      imageAttachments,
      planApprovalRevision: input.planApprovalRevision,
      ...(!continuation && route.kind === "plain"
        ? {
            scheduleUserMessage: input.scheduleUserMessage,
            scheduleTimezone: input.scheduleTimezone,
            locationLabel: input.locationLabel,
          }
        : {}),
      deadlineAtMs,
      continuationPlanned: mayChain && run !== undefined,
      stopRequestedAfter,
      onStarted,
      onChunk,
      onEvent,
    };
    const result =
      route.kind === "team"
        ? await runTeamChatTurns({
            ownerId,
            chatId,
            content,
            route,
            options: baseOptions,
          })
        : await runWorkspaceAgent(
            ownerId,
            chatId,
            content,
            route.kind === "personal"
              ? { ...baseOptions, agentChat: { profile: route.profile } }
              : baseOptions
          );
    if (run) {
      // A segment that ran out of budget with work remaining chains to a
      // fresh serverless invocation, exactly like the Telegram path - the
      // only difference is there is no external message to send.
      const hold =
        Boolean(result.outOfBudget) && mayChain
          ? await holdAndScheduleContinuation(
              ownerId,
              run.id,
              run.segment,
              chatId,
              processHandle !== undefined
            )
          : false;
      const chained = hold !== false;
      if (hold === "deferred") deferredToEditor = true;
      if (chained) {
        // The claimed next segment owns the ledger row now; it closes the
        // run when the task finishes.
      } else if (Boolean(result.outOfBudget) && mayChain) {
        await finishAgentRunForUser(ownerId, run.id, "completed").catch(
          () => {}
        );
        // The closing status the user already saw assumed an automatic
        // continuation was on its way - say so plainly when it wasn't.
        await appendChatMessageForUser(ownerId, {
          chatId,
          role: "assistant",
          content: CONTINUATION_SCHEDULE_FAILED_MESSAGE,
        }).catch(() => {});
      } else {
        await finishAgentRunForUser(ownerId, run.id, "completed").catch(
          () => {}
        );
      }
    }
    return { ...result, runId: run?.id };
  } catch (error) {
    // A transient upstream failure must not throw away the work this
    // segment already did: rescue it with a fresh continuation segment,
    // exactly like the Telegram path. The note persists into the chat so
    // the polling client understands the gap; the continuation segment
    // delivers the real result.
    if (
      run &&
      mayChain &&
      Date.now() - requestStartedAtMs >= RESCUABLE_SEGMENT_MIN_MS &&
      isTransientRunError(error)
    ) {
      const rescued = await holdAndScheduleContinuation(
        ownerId,
        run.id,
        run.segment,
        chatId,
        processHandle !== undefined
      );
      if (rescued) {
        if (rescued === "deferred") deferredToEditor = true;
        const note = await appendChatMessageForUser(ownerId, {
          chatId,
          role: "assistant",
          content: TRANSIENT_ERROR_CONTINUING_MESSAGE,
        }).catch(() => undefined);
        return { message: note, actions: [], outOfBudget: true, runId: run.id };
      }
    }
    // The segment is over for good: the durable row closes with it (a killed
    // invocation never reaches this line, and its row is what the reaper
    // later resumes).
    processStatus = "failed";
    if (run)
      await finishAgentRunForUser(
        ownerId,
        run.id,
        "failed",
        errorMessage(error)
      ).catch(() => {});
    throw error;
  } finally {
    if (deferredToEditor) {
      // Continuation deferred to the open editor task: leave the segment
      // row running so the sweep chains the continuation after it closes.
      processHandle?.detach();
    } else {
      // Close the durable row for this segment; a killed invocation never
      // reaches this line, which is exactly how its row becomes resumable.
      await processHandle?.finish(processStatus);
    }
  }
}

/**
 * Outcome of scheduling a continuation segment: "scheduled" (the endpoint
 * claimed it), "deferred" (the endpoint refused because an editor task
 * still owns the chat — retrying is pointless until that row closes, and
 * the caller must leave its own durable row open so the sweep re-dispatches
 * later), or false (scheduling genuinely failed after retries).
 */
export type ContinuationScheduleOutcome = "scheduled" | "deferred" | false;

/**
 * Self-invokes the continuation endpoint so the next segment runs in a fresh
 * serverless invocation with its own 300s budget. The HMAC signature lets
 * the endpoint trust the request without exposing it publicly.
 */
export async function scheduleContinuation(
  runId: number,
  segment: number
): Promise<ContinuationScheduleOutcome> {
  const secret = ENV.agentContinueSecret;
  if (!secret) return false;
  // A single failed self-call once ended the whole chain - one dropped
  // request between two segments threw away all the finished work. The
  // endpoint acks within milliseconds once the claim lands, so retries are
  // cheap; the caller's remaining runtime budget bounds the loop naturally.
  // An editor-running refusal is NOT retried: it is a deliberate deferral,
  // and treating it as a terminal scheduling failure would close a run
  // whose continuation is merely waiting for the editor to finish.
  let deferred = false;
  const accepted = await retryUntilAccepted({
    attempts: CONTINUATION_SCHEDULE_ATTEMPTS,
    retryDelayMs: CONTINUATION_RETRY_DELAY_MS,
    attempt: async () => {
      const outcome = await scheduleContinuationOnce(secret, runId, segment);
      if (outcome === "deferred") deferred = true;
      return outcome !== false;
    },
  });
  return deferred ? "deferred" : accepted ? "scheduled" : false;
}

async function scheduleContinuationOnce(
  secret: string,
  runId: number,
  segment: number
): Promise<ContinuationScheduleOutcome> {
  const body = JSON.stringify({ runId, segment });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(`${ENV.publicBaseUrl}/api/agent/continue`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [NOVA_SIGNATURE_HEADER]: signSelfCallBody(secret, body),
      },
      body,
      signal: controller.signal,
    });
    if (response.ok) return "scheduled";
    if (response.status === 409) {
      const payload = (await response.json().catch(() => undefined)) as
        | { error?: unknown }
        | undefined;
      if (payload?.error === "editor-running") return "deferred";
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
