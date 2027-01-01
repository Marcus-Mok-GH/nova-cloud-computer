import { startDesktopRecording, stopDesktopRecording, type DesktopRecording } from "../desktopBrowser";
import { isBrowserRecordingId } from "@shared/browserRecording";
import {
  AI_UNAVAILABLE_PREFIX,
  CITATIONS_MESSAGE_PREFIX,
  GOAL_MESSAGE_PREFIX,
  INTERNAL_MESSAGE_PREFIXES,
  PLAN_APPROVAL_STATE_MESSAGE_PREFIX,
  SCHEDULE_CLARIFICATION_MESSAGE_PREFIX,
  TOOL_ACTIVITY_MESSAGE_PREFIX,
} from "@shared/const";
import { sleep } from "@shared/timing";
import { languageForCountry } from "@shared/countries";
import { languages } from "../../client/src/i18n/languages";
import { isKimiK3Model, LLMFLUX_MODELS } from "@shared/models";
import { ENV } from "../_core/env";
import { isE2BConfigured, type E2BSandboxLike } from "../e2b";
import {
  pauseAgentSandbox,
  prepareAgentSandbox,
  syncAgentSandbox,
} from "../sandboxWorkspace";
import { getDatabaseTime, hasAgentStopAfter } from "../db";
import { hasLocalAgentStopAfter } from "../agentStopSignals";
import {
  appendConversationTurn,
  listRecentMemoriesForPrompt,
} from "../memories";
import { listSkillsForPrompt } from "../skills";
import {
  agentAddressFor,
  describeApprovalsForPrompt,
} from "../agents";
import {
  appendChatMessageForUser,
  getChatForUser,
  getCommunicationStyleForUser,
  getPersonalisationForUser,
  resolveActivePersonalityForUser,
  getUserIdentityForUser,
  getUserOnboarding,
  getPreferredLanguageForUser,
  getWorkspaceComputer,
  getWorkspaceTimezoneForUser,
  getWorkspaceLocationLabelForUser,
  listChatMessagesForUser,
  renameChatIfDefaultForUser,
  setWorkspaceTimezoneForUser,
  type PersonalisationDetail,
  type PersonalisationExpertise,
  type PersonalisationProactiveness,
  type PersonalisationSettings,
} from "../db";
import {
  getAiGatewayStatus,
  chatWithAiGateway,
  type GatewayChatMessage,
  type GatewayChatMessageContentPart,
  type GatewayToolCall,
  type GatewayToolDefinition,
  AiGatewayClientError,
} from "../aiGateway";
import type { DesktopCapture } from "../desktopBrowser";
import {
  modelFailureDetail,
  redactModelCredentials,
} from "../modelFailureDetail";
import {
  completeWithWorkspaceModel,
  getActiveCustomModel,
} from "../byokGateway";
import type { CustomModel } from "../../drizzle/schema";
import { recordNovaApiError } from "../novaApiErrors";
import {
  COMPOSIO_TOOLKITS,
  type ComposioToolkit,
  getComposioConnectionStatus,
  toolkitLabel,
} from "../composio";
import {
  isCodeFileName,
  isSubstantialCode,
} from "./workspaceEdits";
import {
  FOLLOW_UP_MESSAGE_PREFIX,
  buildFollowUpMessage,
  normalizeFollowUps,
} from "../followUps";
import {
  buildCitationsMessage,
  citationsContextText,
  normalizeCitations,
  parseCitationsMessage,
} from "@shared/citations";
import { WORKSPACE_TOOLS } from "./workspaceToolSchemas";
import {
  buildUltraplanInstruction,
  isPlanTool,
  parseUltraplanCommand,
  planFileName,
  ultraplanAllowsTool,
  ULTRAPLAN_USAGE,
} from "../ultraplan";
import {
  latestPlanApprovalState,
  latestEffectiveReadyPlanApprovalState,
} from "@shared/planApproval";
import {
  newPlanId,
  planRevisionHash,
  recordPlanApprovalState,
} from "../planApproval";
import {
  AGENT_MODE_MESSAGE_PREFIX,
  START_BUILD_TOOL,
  START_PLANNING_TOOL,
  type AgentMode,
  buildBuildModeInstruction,
  buildChatModePromptBlock,
  chatModeAllowsTool,
  recordAgentMode,
  resolveAgentMode,
} from "../agentMode";
import {
  buildGoalContinuationPrompt,
  buildGoalInstruction,
  GOAL_CLEARED_MESSAGE,
  GOAL_USAGE,
  parseGoalCommand,
  recordGoalState,
  REPORT_GOAL_TOOL,
  type GoalOutcome,
} from "../goal";
import {
  latestGoalState,
  MAX_GOAL_CONTINUATIONS,
  MAX_GOAL_SEGMENTS,
  type GoalState,
} from "@shared/goal";
import {
  type AgentAction,
  type AgentChatRunOptions,
  type WorkspaceAgentOptions,
  type WorkspaceToolActivity,
  SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX,
  readSpecialistAcceptance,
  recordSpecialistAcceptance,
} from "./workspaceAgentTypes";
import {
  type OwnCodingGate,
  type ToolExecution,
  executeWorkspaceTool,
  toolNeedsSandbox,
} from "./workspaceToolExecutor";
import { applicableScheduleClarification } from "../schedulingClarification";
import { describeDeploymentsForUser } from "../siteDeploy";
import { describeWorkspaceEnvVarsForUser } from "../db";
import { launchPreparingNextTurn } from "../agentsInit";
import { RunCitations, citationStyleFor } from "../citations";
// Re-exported so existing importers of this module keep working.
export { isCodeFileName, isSubstantialCode, unifiedDiff } from "./workspaceEdits";
export type {
  AgentAction,
  AgentChatRunOptions,
  WorkspaceAgentOptions,
  WorkspaceToolActivity,
} from "./workspaceAgentTypes";
export { SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX } from "./workspaceAgentTypes";
export { AGENT_MODE_MESSAGE_PREFIX, START_BUILD_TOOL, START_PLANNING_TOOL } from "../agentMode";


/** Identity + team context for one personal-agent run. */

/**
 * Vercel caps functions at 300s; leave a safety margin so the closing reply
 * is persisted well before the instance can be frozen or killed. The webhook
 * anchors the deadline to when the Telegram update ARRIVED, not when the
 * agent run starts - pre-run work (upload download, voice transcription)
 * would otherwise push the closing reply past the hard runtime limit.
 */
export const MAX_RUN_BUDGET_MS = 285_000;
/** Race cap for the model-written closing status; falls back to the template. */
const DEADLINE_CLOSE_MODEL_CAP_MS = 8_000;
/**
 * Remaining budget a call must have before it may start. A call begun with
 * too little left is cut off mid-flight by the deadline race, which reports an
 * interrupted step and then restarts the same work from scratch in the next
 * segment - so a long tool gets a floor large enough to actually finish inside
 * one segment rather than being started doomed.
 */
/** Sub-agent calls (research, thinker) run longer than an ordinary tool. */
const MIN_SUBAGENT_BUDGET_MS = 90_000;
/**
 * The coding specialist works in durable time slices, so it no longer needs
 * most of a segment to finish: it only needs enough time to wake the
 * sandbox, register its durable process row, and checkpoint a paused slice.
 * The old 210s floor made late delegation impossible (the specialist was
 * skipped outright whenever the main agent spent >75s before calling it).
 *
 * The floor must exceed the editor's own 60s slice-close reserve
 * (EDITOR_SLICE_CLOSE_RESERVE_MS in workspaceTools/editor.ts) plus the
 * sandbox wake/registration it performs before the slice starts: at the
 * old 30s floor a call could start with less time remaining than its
 * close reserve, so it paused as "incomplete" having done no work and
 * burned a whole continuation cycle. 75s leaves ~15s of real slice time
 * in the worst case — enough to register and checkpoint honestly.
 */
const MIN_EDITOR_BUDGET_MS = 75_000;

/**
 * Reserve a long sub-agent call must have before it may start; ordinary tools
 * get no reserve (0) and keep the exact-deadline check they always had.
 */
function requiredBudgetFor(name: string): number {
  if (name === "editor" || name === "code_task") return MIN_EDITOR_BUDGET_MS;
  if (name === "research_web" || name === "thinker") return MIN_SUBAGENT_BUDGET_MS;
  return 0;
}
/** Skip the final model round when less than this remains. */
const FINAL_ROUND_MIN_REMAINING_MS = 45_000;
/**
 * Thinking-block streaming cadence: reasoning-capable models emit their
 * private reasoning as reasoning_content deltas, which are shown live as a
 * collapsible thinking block (like the tool blocks). The two beats are
 * deliberate: what the user watches is coalesced to about ten updates a
 * second so the panel reads as a transcript, while the ledger copy - the row
 * a reload or another channel reads - is written about once a second so a
 * fast stream cannot become a run of database writes. Both beats still emit
 * the settled state, which carries the complete text.
 */
const THINKING_LIVE_INTERVAL_MS = 100;
const THINKING_PERSIST_INTERVAL_MS = 800;
/** Cap on the reasoning text kept in a thinking block (reasoning can be long). */
const THINKING_DETAIL_LIMIT = 20_000;
/**
 * How often a streaming run asks the database whether someone pressed /stop.
 * A stop served by this same instance is seen on the next chunk without a
 * query (see agentStopSignals); this cadence only covers stops served
 * elsewhere, where a second or two of delay is acceptable.
 */
const STOP_DB_POLL_MS = 2_000;

// Re-exported so existing importers of this module keep working.
export { TOOL_ACTIVITY_MESSAGE_PREFIX };
export { GOAL_COMMAND, REPORT_GOAL_TOOL } from "../goal";
export {
  CODER_NUDGE_PREFIX,
  FAILURE_NUDGE_PREFIX,
} from "./workspacePrompt";
export { setGatewayRetryBackoffForTests } from "./workspaceRetry";

import {
  END_TURN_NUDGE_PREFIX,
  REPEATED_FAILURE_PREFIX,
  failureNudgeFor,
  coderNudgeFor,
  formatPersonalisationForPrompt,
  formatPersonalityForPrompt,
  formatLanguageForPrompt,
  formatCurrentTimeForPrompt,
  WORKSPACE_AGENT_PROMPT,
  agentIdentityPromptBlock,
} from "./workspacePrompt";
import {
  getConnectedConnectorToolkits,
  getConnectorToolkitStates,
  workspaceToolsForConnectors,
  emailReplyAllowsTool,
  connectorStatusLine,
} from "./workspaceConnectors";
import {
  toolCallWrittenAsText,
  errorChainText,
  toolSummary,
} from "./workspaceActivity";
import {
  RunDeadlineExceeded,
  raceToolDeadline,
  chatWithGatewayRetry,
  type GatewayRetryState,
} from "./workspaceRetry";

export {
  END_TURN_NUDGE_PREFIX,
  REPEATED_FAILURE_PREFIX,
  failureNudgeFor,
  coderNudgeFor,
  agentIdentityPromptBlock,
  getConnectedConnectorToolkits,
  workspaceToolsForConnectors,
  emailReplyAllowsTool,
  connectorStatusLine,
};

const DEFAULT_CHAT_TITLES = new Set([
  "New workspace conversation",
  "New conversation",
  "Telegram Chat",
]);

/** Generates a concise title for a chat based on its first user and assistant messages, but only when the title is still a default placeholder. */
export async function autoTitleChatForUser(
  ownerId: number,
  chatId: string
): Promise<void> {
  try {
    const chat = await getChatForUser(ownerId, chatId);
    if (!chat || !DEFAULT_CHAT_TITLES.has(chat.title)) return;
    const messages = await listChatMessagesForUser(ownerId, chatId);
    const firstUser = messages?.find(m => m.role === "user");
    // The LAST assistant text row, not the first: a run also persists the
    // lines it says before each tool call, and the closing reply is what the
    // turn was actually about.
    const lastAssistant = messages?.findLast(
      m =>
        m.role === "assistant" &&
        !m.content.startsWith(TOOL_ACTIVITY_MESSAGE_PREFIX) &&
        !m.content.startsWith(SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX) &&
        !m.content.startsWith(AGENT_MODE_MESSAGE_PREFIX) &&
        !m.content.startsWith(FOLLOW_UP_MESSAGE_PREFIX) &&
        !m.content.startsWith(GOAL_MESSAGE_PREFIX) &&
        !m.content.startsWith(SCHEDULE_CLARIFICATION_MESSAGE_PREFIX) &&
        !m.content.startsWith(CITATIONS_MESSAGE_PREFIX)
    );
    if (!firstUser || !lastAssistant) return;
    const prompt = [
      "Generate a concise 3-6 word title for this conversation. Reply with the title only - no quotes, no trailing punctuation.",
      firstUser.content,
      lastAssistant.content,
    ].join("\n");
    const result = await completeWithWorkspaceModel(
      ownerId,
      prompt.slice(0, 2000)
    );
    const raw = String(result.text ?? "")
      .trim()
      .split("\n")[0]
      .replace(/^["']+|["']+$/g, "")
      .trim()
      .slice(0, 60);
    if (raw)
      await renameChatIfDefaultForUser(
        ownerId,
        chatId,
        raw,
        Array.from(DEFAULT_CHAT_TITLES)
      );
  } catch (error) {
    console.error("[Chat title] auto-title failed", error);
  }
}

/**
 * Runs the workspace agent for a message: a tool-calling loop over the AI
 * gateway. Every message goes through the model with workspace tools
 * (create/read/edit/rename/move/delete files and folders, Telegram, VM runs);
 * the loop executes requested tools and continues until the model produces a
 * final text reply (or the round cap is hit).
 */
export async function runWorkspaceAgent(
  ownerId: number,
  chatId: string,
  content: string,
  options: WorkspaceAgentOptions = {}
) {
  let firstBrowse: WorkspaceToolActivity | undefined;
  let recording: DesktopRecording | undefined;
  let recordingStart: Promise<void> | undefined;
  let recordingClosed = false;
  const activityAppends = new Map<string, Promise<void>>();
  const terminalActivities = new Set<string>();
  const emitTool = async (tool: WorkspaceToolActivity) => {
    if (terminalActivities.has(tool.id)) return;
    if (recordingClosed && tool.name === "browse") return;
    // Seal the activity before awaiting the event sink, so delayed producers
    // cannot reopen it while its terminal event or append is pending.
    if (tool.state !== "running") terminalActivities.add(tool.id);
    if (tool.name === "browse" && tool.state === "running" && !firstBrowse)
      firstBrowse = tool;
    if (firstBrowse?.id === tool.id) {
      tool = { ...tool, ...(recording ? { browserRecordingId: recording.id } : {}) };
      firstBrowse = tool;
    }
    if (tool.browserRecordingId && !isBrowserRecordingId(tool.browserRecordingId)) {
      tool = { ...tool, browserRecordingId: undefined };
    }
    try {
      await options.onEvent?.({ type: "tool", tool });
    } catch {}
    // A recording update may have been awaiting its event when the run closed.
    if (recordingClosed && tool.name === "browse") return;

    // An event sink can finish after a terminal transition overtakes it.
    if (tool.state === "running" && terminalActivities.has(tool.id)) return;

    // Serialize appends for this activity only, including terminal states.
    // Do not race the queue against a timer: an uncancelled insert could then
    // land after the terminal row and final reply. Database connection and
    // statement timeouts still bound individual database operations.
    const previous = activityAppends.get(tool.id) ?? Promise.resolve();
    const pending = previous.then(async () => {
      if (tool.state === "running" && terminalActivities.has(tool.id)) return;
      // Persist accepted states (including "running") so the web app can show
      // the task as it happens; the client renders the latest row per id.
      try {
        const persistedTool = tool.preview
          ? { ...tool, preview: { ...tool.preview, content: "" } }
          : tool;
        await appendChatMessageForUser(ownerId, {
          chatId,
          role: "assistant",
          content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify(persistedTool)}`,
        });
      } catch (error) {
        console.error("[Tool activity] failed to persist", error);
      }
    });
    activityAppends.set(tool.id, pending);
    await pending;
    if (activityAppends.get(tool.id) === pending)
      activityAppends.delete(tool.id);
  };
  /**
   * In a team chat every reply is attributed to the agent that wrote it;
   * personal and ordinary chats keep unattributed replies.
   */
  const authorPrefix = options.agentChat?.team
    ? `[${options.agentChat.profile.name}] `
    : "";
  /**
   * Appends the assistant's reply to the chat and returns the persisted
   * message. Every call is an end-of-run reply, so the completed turn is
   * also captured into the chat's conversation memory (the record the
   * search_memories / read_memory tools serve). appendConversationTurn
   * never throws - a memory failure must not break the run.
   */
  /**
   * Model output is not trusted to open with an internal ledger marker. Read
   * back from the chat, a row that begins with one is indistinguishable from
   * state the server recorded itself (the goal, the workflow mode, the follow-up
   * chips, tool activity), and the run loop acts on that state unattended - so
   * text the model merely read (an email, a fetched page, a file, connector
   * data) must not be able to leave one behind. A zero-width space keeps the
   * text the user reads intact while stopping it from parsing as a marker.
   */
  const defuseInternalMarker = (text: string): string =>
    INTERNAL_MESSAGE_PREFIXES.some(prefix => text.startsWith(prefix))
      ? `\u200b${text}`
      : text;
  const closeRecordingActivity = async () => {
    if (recordingClosed) return;
    if (firstBrowse?.state === "running") {
      await emitTool({ ...firstBrowse, state: "failed" });
    }
    recordingClosed = true;
  };
  const persistAssistant = async (reply: string) => {
    await closeRecordingActivity();
    const message = await appendChatMessageForUser(ownerId, {
      chatId,
      role: "assistant",
      content: `${authorPrefix}${defuseInternalMarker(reply)}`,
    });
    const turn = { userText: content, assistantText: reply };
    if (options.agentChat) {
      await appendConversationTurn(ownerId, chatId, turn, {
        agentId: options.agentChat.profile.id,
      });
    } else {
      await appendConversationTurn(ownerId, chatId, turn);
    }
    return message;
  };
  /**
   * Persists the text a round streamed before its tool calls as its own
   * assistant row, written ahead of the tool rows those calls append. Without
   * this the ledger only ever held the final reply, so a line like "let me
   * check that" disappeared from the chat the moment the run settled even
   * though the user watched it stream in. This is interim narration, not the
   * turn's reply, so it is deliberately not captured into conversation memory.
   */
  const persistRoundText = async (text: string) => {
    try {
      await appendChatMessageForUser(ownerId, {
        chatId,
        role: "assistant",
        content: `${authorPrefix}${defuseInternalMarker(text)}`,
      });
    } catch (error) {
      console.error("[Chat] failed to persist interim reply text", error);
    }
  };

  const actions: AgentAction[] = [];
  const deadlineAtMs = options.deadlineAtMs ?? Date.now() + MAX_RUN_BUDGET_MS;
  const retryState: GatewayRetryState = { rateLimitRetriesUsed: 0 };
  // Summaries of the tool calls in the current round - they brief the model
  // on the closing reply when the run runs out of time before the final round.
  let lastRoundSummaries: string[] = [];
  // The run ends ONLY when the model calls end_turn. A text-only round is
  // kept as the running draft reply and nudged, so the final answer is never
  // lost if the model forgets the explicit end. The chars companion records
  // how much of that draft already streamed to the client.
  let draftReply = "";
  let draftStreamedChars = 0;
  let endTurnCalled = false;
  /**
   * Closing reply for a run that hits its time budget: the last round's
   * completed tool summaries brief the model that writes it, so the user still
   * hears where things
   * stand, and naming the step that was cut short - skipped or interrupted -
   * instead of counting it among the completed work.
   */
  /** The closing status when the run budget runs out is written by the model
   * - honest, specific, in Nova's own words. There is deliberately no canned
   * fallback: if the gateway will not answer in time, the run falls through
   * to the ordinary empty-reply handling instead of pretending with template
   * text. The race cap keeps the closing reply inside the request budget. */
  const composeDeadlineClose = async (
    unfinishedTool: string | null = null,
    unfinishedToolStarted = true
  ): Promise<string> => {
    const summaries = lastRoundSummaries
      .map(summary => `- ${summary}`)
      .join("\n");
    try {
      const completion = (await Promise.race([
        completeWithWorkspaceModel(
          ownerId,
          `You are Nova, an AI assistant working inside the user's personal cloud workspace. You just hit the end of the time you may spend on this single message; your work so far stops here but the conversation continues.

Completed steps:
${summaries || "(none recorded yet)"}
${unfinishedTool ? `\nThe \`${unfinishedTool}\` step was ${unfinishedToolStarted ? "still running when time ran out and was interrupted, not finished" : "skipped because time ran out before it could start"}.` : ""}

${
  options.continuationPlanned
    ? `Write a short progress status (2-4 sentences): what got done so far and what is still left. The work continues automatically in a few seconds without any user action. Do not ask the user to reply or wait, and do not mention time budgets, segments, or limits. Output only that message.`
    : `Write a short, honest status message to the user (2-4 sentences): what got done, what is unfinished, and that they can send "continue" so you pick up exactly where you left off. Output only that message.`
}`
        ).catch(() => null),
        sleep(DEADLINE_CLOSE_MODEL_CAP_MS),
      ])) as { text?: unknown } | null | undefined;
      const text =
        typeof completion?.text === "string" ? completion.text.trim() : "";
      return text && text.length <= 800 ? text : "";
    } catch {
      return "";
    }
  };
  // Everything streamed to the client during this run - needed by the catch
  // below to keep the partial reply when the gateway fails mid-run.
  let streamedRunText = "";
  // Failure disclosure: the failed tool calls of the run that are still
  // unresolved, keyed by exact call (name + arguments). A call that later
  // succeeds with the same arguments is recovered and drops out, so only
  // failures the user may need to hear about reach the failure nudge and the
  // error-path close-out note. Declared outside the try so the catch can still
  // disclose them. The map of failure counts below intercepts a model stuck
  // repeating an identical failing call.
  const failedSteps = new Map<string, string>();
  // Whether this run routes to the workspace's own provider (BYOK).
  // Declared outside the try so the catch below can surface the provider's
  // raw error instead of the built-in service's sanitized notice.
  let byok = false;
  // Whether the failure that ends the run came from the model call itself
  // (a gateway round) rather than from a setup, database, or sandbox step.
  // Model-call failures AND the readiness gates that stop a run before any
  // model round (gateway not configured, unreachable, allowance exhausted)
  // are recorded to the admin notification tab - `!byok` alone would also
  // capture errors like a failed sandbox wake, and a BYOK run routes to the
  // user's own provider, which is never logged.
  let modelCallFailed = false;
  const failedAttempts = new Map<
    string,
    { count: number; firstFailure: string }
  >();
  let failureNudgeSent = false;

  // A team hand-off turn is context for the next teammate only: the user's
  // real message was already persisted by the first teammate's run.
  // `persistedUserMessage` is the mirror case: the run does own the write, but
  // the caller has already framed `content` with instructions the user never
  // typed (an inbound email), so the ledger gets what was actually sent while
  // the model still reads the framed version.
  if (options.persistUserMessage !== false) {
    // The user's row must land before the run starts. If it cannot be written
    // the turn must fail here rather than continue: the reply would otherwise
    // be persisted against a message that never made it into the ledger, and
    // the sent message would vanish from the conversation on the next poll.
    const persisted = await appendChatMessageForUser(ownerId, {
      chatId,
      role: "user",
      content: options.persistedUserMessage ?? content,
    });
    if (!persisted) {
      throw new Error("Nova could not save your message. Please try sending it again.");
    }
  }

  // `/ultraplan <task>` turns this turn into a deep, planning-only pass. The
  // typed command stays the persisted user bubble; the planning directive is
  // added to the model's turn only. Inbound-email runs are untrusted input and
  // never get the mode.
  const ultraplan = options.emailReply
    ? null
    : parseUltraplanCommand(content);
  let activePlanId: string | undefined =
    ultraplan?.task ? newPlanId() : undefined;
  let planWrittenThisRun = false;
  // A plan-write call that never landed, cleared by any later plan write
  // that did. A failed revision leaves the stored file at its previous
  // revision, so restoring approval for it would offer a plan the reply
  // did not describe - the failed save is tracked here so the settle gate
  // can withhold the controls until a revision is actually saved, and the
  // settled reply can say so out loud.
  let planWriteFailure: string | undefined;
  let planApprovalAccepted = false;
  let planApprovalRejected = false;
  // Explicit /ultraplan is also a pending-approval plan. Persist the same
  // workflow marker used by auto-planning so the chat can offer approval and
  // the next user reply transitions to build mode.
  if (ultraplan?.task) {
    await recordAgentMode(ownerId, chatId, "plan");
    await recordPlanApprovalState(ownerId, chatId, {
      status: "pending",
      planId: activePlanId!,
    });
  }

  // `/goal <objective>` starts an autonomous chase - the agent works round after
  // round toward the objective, and the chained segments of a long run continue
  // it - until it reports the goal met or blocked. Like /ultraplan, the typed
  // command stays the persisted user bubble and the directive is added to the
  // model's turn only, and inbound-email runs never get it.
  const goalCommand = options.emailReply ? null : parseGoalCommand(content);

  // The workspace sandbox is woken lazily, on the first tool that needs the
  // live filesystem (see wakeSandbox below). `sandboxWake` stays a
  // resolved-undefined promise until then, so it shares one binding with the
  // finally block: an early return (a usage answer, an unreachable gateway) or
  // a text-only run never boots a machine at all.
  let sandboxWake: Promise<E2BSandboxLike | undefined> =
    Promise.resolve(undefined);
  let sandboxWorkspaceId: number | undefined;
  /** True once a tool actually asked for the sandbox this run. */
  let wakeStarted = false;

  try {
    // `/ultraplan` with no task plans nothing: answer with usage instead of
    // waking the sandbox or spending an agent run.
    if (ultraplan && !ultraplan.task) {
      await options.onChunk?.(ULTRAPLAN_USAGE);
      const message = await persistAssistant(ULTRAPLAN_USAGE);
      return { message, actions: [], outOfBudget: false };
    }
    // `/goal` with nothing to aim at, and `/goal clear`, are answered here too:
    // neither spends an agent run, and clearing must record the goal's end so
    // the next run does not pick the chase back up.
    if (goalCommand?.kind === "usage") {
      await options.onChunk?.(GOAL_USAGE);
      const message = await persistAssistant(GOAL_USAGE);
      return { message, actions: [], outOfBudget: false };
    }
    if (goalCommand?.kind === "clear") {
      await recordGoalState(ownerId, chatId, {
        objective: "",
        status: "cleared",
        segments: 0,
      });
      await options.onChunk?.(GOAL_CLEARED_MESSAGE);
      const message = await persistAssistant(GOAL_CLEARED_MESSAGE);
      return { message, actions: [], outOfBudget: false };
    }
    // A workspace with its own provider (BYOK) never depends on the built-in
    // gateway, so its health flags do not gate the run. The flag also lets
    // the catch below surface the provider's raw error instead of the
    // built-in service's sanitized notice.
    const customModel = await getActiveCustomModel(ownerId);
    byok = Boolean(customModel);
    // The chat's selected model and deep-thinking effort, read once per run:
    // rounds and transient retries reuse them, so switching either
    // mid-conversation cannot change the settings serving a run that is
    // already in flight. The gateway re-checks the plan on every request, so
    // this is routing and depth only.
    const chatRow = await getChatForUser(ownerId, chatId);
    const chatModel = chatRow?.model ?? undefined;
    const chatEffort = chatRow?.effort ?? undefined;
    if (!customModel) {
      const status = await getAiGatewayStatus(ownerId);
      // An LLMFlux selection (Claude Opus 5.5 / Sonnet 5.6) is served by its
      // own provider: a Pollinations outage or a missing Pollinations key
      // must not reject the run before the gateway's LLMFlux credential
      // preflight gets its say. The shared request-allowance check below
      // still applies to every built-in model.
      const llmfluxSelection = !!chatModel && LLMFLUX_MODELS.has(chatModel);
      if (!llmfluxSelection && !status.configured) {
        const reply =
          "Nova's AI is not connected on this workspace yet. An administrator must finish setting it up before chat is available.";
        await options.onChunk?.(reply);
        const message = await persistAssistant(reply);
        // A readiness gate that stops every built-in model is a model failure
        // the operator must see: record it so the admin notification tab
        // alerts instead of staying silent.
        void recordNovaApiError({
          ownerId,
          error: new AiGatewayClientError(
            "Nova's AI gateway is not configured on this workspace (POLLINATIONS_API_KEY missing or a placeholder).",
            "configuration"
          ),
          isNovaModel: true,
        }).catch(() => {});
        return { message, actions: [], outOfBudget: false };
      }
      if (
        !llmfluxSelection &&
        (!status.reachable ||
          (status.providerConfigurationKnown && !status.providerConfigured))
      ) {
        const reply =
          "Nova's AI service is temporarily unreachable. Please try again shortly.";
        await options.onChunk?.(reply);
        const message = await persistAssistant(reply);
        // A dead gateway stops every built-in model; record it so the admin
        // tab surfaces the outage instead of the operator finding out only
        // when a user complains.
        void recordNovaApiError({
          ownerId,
          error: new AiGatewayClientError(
            "Nova's AI gateway is unreachable (health probe failed or the provider is not configured).",
            "unavailable"
          ),
          isNovaModel: true,
        }).catch(() => {});
        return { message, actions: [], outOfBudget: false };
      }
      if (status.allowance.exhausted) {
        const reply = `Nova's shared request allowance is exhausted (${status.allowance.usedRequests}/${status.allowance.maxRequests} requests used). Please try again later or contact an administrator to raise the cap.`;
        await options.onChunk?.(reply);
        const message = await persistAssistant(reply);
        // An exhausted allowance blocks every built-in model for this owner;
        // record it so the operator is told to raise the cap.
        void recordNovaApiError({
          ownerId,
          error: new AiGatewayClientError(
            `Nova's shared request allowance is exhausted (${status.allowance.usedRequests}/${status.allowance.maxRequests} requests used).`,
            "allowance_reached"
          ),
          isNovaModel: true,
        }).catch(() => {});
        return { message, actions: [], outOfBudget: false };
      }
    }

    let computer = await getWorkspaceComputer(ownerId);
    // The sandbox is woken LAZILY, the first time a tool that actually needs
    // the live filesystem runs (see toolNeedsSandbox): a file/folder/plan
    // mutation, run_bash, or the editor. A run that only answers, researches
    // the web, or reads memories never boots a machine - waking one for every
    // message was pure cost for the majority of turns.
    //
    // `wakeSandbox()` is idempotent: the first caller starts E2B and emits the
    // activity row, later callers share the same promise. It resolves to the
    // live machine, or undefined when E2B is not configured or the wake fails
    // (the run then degrades to direct database tools, exactly as before).
    const wakeComputer = computer;
    sandboxWorkspaceId = wakeComputer.workspace.id;
    const wakeSandbox = (): Promise<E2BSandboxLike | undefined> => {
      if (wakeStarted) return sandboxWake;
      wakeStarted = true;
      sandboxWake = (async () => {
        if (!isE2BConfigured()) return undefined;
        // Start the wake before the activity row: the row is bookkeeping and
        // must not stand between the run and E2B.
        const wake = prepareAgentSandbox(ownerId, wakeComputer);
        await emitTool({
          id: "sandbox-wake",
          name: "wake_sandbox",
          state: "running",
          args: {},
        });
        const sandbox = await wake;
        // Flip the row as soon as the wake lands, wherever the run has got to
        // by then: completed with the live machine, failed when the run fell
        // back to direct database tools.
        await emitTool({
          id: "sandbox-wake",
          name: "wake_sandbox",
          state: sandbox ? "completed" : "failed",
          args: {},
          summary: sandbox
            ? "Woke the workspace sandbox and synced the files into it."
            : "The workspace sandbox could not be woken this run; continuing with direct workspace storage.",
        });
        return sandbox;
      })();
      return sandboxWake;
    };
    const { connected, expired, errored: _errored } =
      await getConnectorToolkitStates(ownerId);
    if (!connected.includes("github") && ENV.githubAccessToken) {
      connected.push("github");
      const index = expired.indexOf("github");
      if (index !== -1) expired.splice(index, 1);
    }
    const identity = await getUserIdentityForUser(ownerId);
    const communicationStyle = await getCommunicationStyleForUser(ownerId);
    // The language the user picked in Settings wins. Without one, the country
    // they signed up from (onboarding's country question) picks the reply
    // language when it maps to one Nova ships. Either way every reply is
    // pinned to that language instead of letting the model drift into some
    // other one mid-conversation.
    const preferredLanguage = await getPreferredLanguageForUser(ownerId);
    // A saved ID that Nova no longer ships must not block the country fallback:
    // the prompt formatter would drop it, leaving the reply with no language.
    const savedLanguage = languages.some(option => option.id === preferredLanguage)
      ? preferredLanguage
      : null;
    const accountLanguage =
      savedLanguage ??
      languageForCountry((await getUserOnboarding(ownerId))?.country);
    const personalisation = await getPersonalisationForUser(ownerId);
    const personality = await resolveActivePersonalityForUser(ownerId);
    // The deployment registry - every site's ID, URL and description - rides
    // along in the system prompt so targeting deployments stays explicit
    // across every chat.
    const deploymentsLine = await describeDeploymentsForUser(ownerId);
    // The workspace's environment variables, by NAME only - values never
    // enter the prompt. deploy_website attaches them to a deployment by name.
    const environmentVarsLine = await describeWorkspaceEnvVarsForUser(ownerId);
    const userLine = identity.username
      ? `@${identity.username}${identity.name ? ` (${identity.name})` : ""}`
      : identity.name || identity.email || "the user";
    // present_file and send_progress_update are Telegram-only: over Telegram
    // the user sees none of the tool activity, so interim notes are needed -
    // in the web app the user watches the tool activity live, and offering
    // the tool there only produces stray Telegram pings.
    // This conversation's workflow mode (chat -> plan -> build). Only ordinary
    // assistant chats participate; ultraplan, inbound-email, and personal-agent
    // runs keep their own tool rules unchanged. The mode is recorded as an
    // internal marker row, and the rows are read once here and reused for the
    // model history below.
    const modesEnabled = !ultraplan && !options.emailReply && !options.agentChat;
    const priorMessages =
      (await listChatMessagesForUser(ownerId, chatId)) ?? [];
    // Resolve the timezone automation schedules run in. A live web request
    // supplies the browser zone; it is also saved so later Telegram runs can
    // reuse it. Telegram has no browser zone, so its runs fall back to the
    // saved workspace zone, then to the most recent automation's zone. All of
    // this is best-effort: a lookup failure simply leaves the zone unresolved
    // and the scheduling tools ask over Telegram (or fail closed on web).
    const isValidScheduleTimezone = (value: string | null | undefined) => {
      if (!value) return false;
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
        return true;
      } catch {
        return false;
      }
    };
    let effectiveScheduleTimezone =
      options.scheduleTimezone &&
      isValidScheduleTimezone(options.scheduleTimezone)
        ? options.scheduleTimezone
        : undefined;
    // The prompt's current-time line needs the user's zone on EVERY run -
    // continuations, personal/team chats, and scheduled executions included -
    // not only where automation scheduling is authorized. Load the saved
    // zone for prompt context independently of the scheduling gates below;
    // those gates still govern saving a live browser zone and exposing the
    // zone to the automation tools.
    if (!effectiveScheduleTimezone) {
      try {
        const savedTimezone =
          typeof getWorkspaceTimezoneForUser === "function"
            ? await getWorkspaceTimezoneForUser(ownerId).catch(() => null)
            : null;
        if (savedTimezone && isValidScheduleTimezone(savedTimezone)) {
          effectiveScheduleTimezone = savedTimezone;
        }
      } catch {
        // Timezone resolution must never block the run.
      }
    }
    if (
      options.scheduleUserMessage !== undefined &&
      !options.emailReply &&
      !options.agentChat &&
      (options.channel === "web" || options.channel === "telegram")
    ) {
      try {
        if (effectiveScheduleTimezone) {
          if (options.channel === "web")
            await setWorkspaceTimezoneForUser(
              ownerId,
              effectiveScheduleTimezone
            ).catch(() => undefined);
        } else {
          if (options.channel === "telegram") {
            const { listUserAutomations } = await import("../userAutomations");
            const rows = await listUserAutomations(ownerId).catch(() => []);
            const latest = [...rows]
              .reverse()
              .find(row => isValidScheduleTimezone(row.scheduleTimezone));
            if (latest) effectiveScheduleTimezone = latest.scheduleTimezone;
          }
        }
      } catch {
        // Timezone resolution must never block the run.
      }
    }
    // The location label the user explicitly shared in Settings, for the
    // prompt's current-time line. The SAVED setting is the consent record
    // and is resolved fresh at execution time - including for queued runs -
    // so revoking sharing takes effect immediately everywhere. A
    // request-supplied label (options.locationLabel) is deliberately NOT
    // trusted here: a stale browser cache on another device, or a label
    // captured in a queue payload before revocation, must never override a
    // cleared/absent saved value, and an origin-wide cache must never leak
    // one account's label into another account's prompt. Outside-sender
    // email replies (emailReply) never receive the owner's location either:
    // it was shared for the owner's own local context, not for replies to
    // third parties. Absent means "not shared" - the prompt then carries
    // time alone. Best-effort like the timezone above.
    let sharedLocationLabel: string | null = null;
    if (!options.emailReply) {
      try {
        sharedLocationLabel =
          (await getWorkspaceLocationLabelForUser(ownerId))?.trim() || null;
      } catch {
        sharedLocationLabel = null;
      }
    }
    const pendingScheduleClarification =
      (options.channel === "web" || options.channel === "telegram") &&
      options.scheduleUserMessage !== undefined
        ? applicableScheduleClarification(
            priorMessages,
            options.scheduleUserMessage
          )
        : undefined;
    const resolvedMode = modesEnabled
      ? resolveAgentMode(priorMessages)
      : { mode: "build" as const, isNewChat: false, fromPlan: false };
    let agentMode: AgentMode = ultraplan ? "plan" : resolvedMode.mode;
    const previousPlanState = latestPlanApprovalState(priorMessages);
    // The latest *ready* row that no approval supersedes. A pending row is
    // only ever the latest when a turn wrote nothing new (a question about
    // the stored plan) or a plan write failed, so comparing the file against
    // it would strand the stored plan's approval controls forever; comparing
    // against the last ready revision re-offers approval for the stored plan
    // as soon as a turn settles without touching it.
    const previousReadyState =
      latestEffectiveReadyPlanApprovalState(priorMessages);
    // A plan marker is not approval. Keep every ordinary reply and automatic
    // continuation in the read-only planning toolset until the web client sends
    // a structured approval for the exact ready revision.
    if (
      modesEnabled &&
      !ultraplan &&
      priorMessages.some(message =>
        message.content === `${AGENT_MODE_MESSAGE_PREFIX}plan`
      )
    ) {
      const latestMode = [...priorMessages]
        .reverse()
        .find(message => message.content.startsWith(AGENT_MODE_MESSAGE_PREFIX))
        ?.content.slice(AGENT_MODE_MESSAGE_PREFIX.length);
      if (latestMode === "plan") {
        agentMode = "plan";
        activePlanId = previousPlanState?.planId ?? newPlanId();
        if (!previousPlanState) {
          await recordPlanApprovalState(ownerId, chatId, {
            status: "pending",
            planId: activePlanId,
          });
        }
        const requestedRevision = options.planApprovalRevision;
        if (!requestedRevision && previousPlanState?.status === "ready") {
          await recordPlanApprovalState(ownerId, chatId, {
            status: "pending",
            planId: previousPlanState.planId,
          });
        }
        if (requestedRevision) {
          const planFile = computer.files.find(
            file =>
              (file.folderId ?? null) === null &&
              file.name.toLowerCase() === planFileName(chatId).toLowerCase()
          );
          const currentRevision = planFile
            ? planRevisionHash(String(planFile.content ?? ""))
            : null;
          if (
            previousPlanState?.status === "ready" &&
            previousPlanState.revision === requestedRevision &&
            currentRevision === requestedRevision
          ) {
            planApprovalAccepted = true;
            agentMode = "build";
            await recordPlanApprovalState(ownerId, chatId, {
              status: "approved",
              planId: previousPlanState.planId,
              revision: requestedRevision,
            });
            await recordAgentMode(ownerId, chatId, "build");
          } else {
            planApprovalRejected = true;
            activePlanId = newPlanId();
            await recordPlanApprovalState(ownerId, chatId, {
              status: "pending",
              planId: activePlanId,
            });
          }
        }
      }
    }
    // A brand-new conversation starts in chat mode; record it so the mode
    // survives the turn. A plan marker alone never grants build permissions.
    if (modesEnabled && resolvedMode.isNewChat)
      await recordAgentMode(ownerId, chatId, "chat");

    /**
     * The goal chase this run is part of, or null when it is an ordinary run.
     *
     * A `/goal <objective>` message starts one; a conversation whose last goal
     * row is still `active` carries it on - which is what makes the chase
     * survive the chained segments of a long run, and a user who left it
     * unfinished. Every run that chases spends one of the goal's segment
     * allowance, so an unmet goal cannot be pursued forever.
     */
    let goal: GoalState | null = null;
    // A chase is a single-agent pursuit, so the runs that keep their own rules
    // never pick the conversation's goal up, even when one is running. An
    // inbound-email run is untrusted input from a stranger; an /ultraplan turn
    // is read-only by contract and cannot report an outcome; and a team
    // member's turn is one contribution to a discussion, not a run of its own.
    // The user's next ordinary message resumes the chase.
    if (!options.emailReply && !ultraplan && !options.agentChat?.team) {
      if (goalCommand?.kind === "set") {
        goal = {
          objective: goalCommand.objective,
          status: "active",
          segments: 1,
        };
      } else {
        const existing = latestGoalState(priorMessages);
        if (
          existing?.status === "active" &&
          existing.segments < MAX_GOAL_SEGMENTS
        )
          goal = { ...existing, segments: existing.segments + 1 };
        else if (existing?.status === "active") {
          // The chase has spent its allowance. Stop, and record that it did -
          // the alternative is an unmet goal quietly spending credits forever.
          await recordGoalState(ownerId, chatId, {
            ...existing,
            status: "unfinished",
          });
        }
      }
    }
    if (goal) await recordGoalState(ownerId, chatId, goal);
    const goalRun = goal !== null;
    // A chase is work, not a question: it runs in build mode whatever the
    // conversation's stage was. Chat mode is research-only and plan mode is
    // read-only, and neither offers report_goal - a chase there could neither
    // change anything nor report that it was done. Setting a goal is the user
    // saying to get on with it, which is what entering build mode means.
    if (goalRun && modesEnabled && agentMode !== "build") {
      agentMode = "build";
      await recordAgentMode(ownerId, chatId, "build");
    }

    // Follow-up chips are a web-app affordance: follow_up proposes tappable
    // next actions that sit under the reply, which Telegram cannot render, so
    // the tool is withheld from every Telegram run (mode allowlists included).
    // Inbound-email runs drop it through their own strict allowlist below.
    // The automation tools need a live request carrying the exact latest
    // user message (their guard input). Web runs supply the browser timezone;
    // Telegram runs reuse the saved workspace timezone (or ask which timezone
    // to use when none is known yet), so they are withheld only from
    // email-reply and personal-agent runs, which have neither guard input.
    // list_automations and delete_automation need no timezone at all, so on
    // Telegram they are offered even before a timezone is known; create and
    // edit stay offered there too so the tools can ask for the timezone
    // through the clarification flow instead of the model having no tool.
    const isAutomationTool = (name: string) =>
      name === "schedule_automation" ||
      name === "list_automations" ||
      name === "edit_automation" ||
      name === "delete_automation";
    const automationToolsAllowed = (name: string) =>
      !isAutomationTool(name) ||
      (!options.emailReply &&
        !options.agentChat &&
        options.scheduleUserMessage !== undefined &&
        (options.channel === "telegram" ||
          (options.channel === "web" && Boolean(effectiveScheduleTimezone))));
    const allTools = workspaceToolsForConnectors(connected).filter(
      tool =>
        !(options.channel === "telegram" &&
          (tool.function.name === "follow_up" ||
            tool.function.name === "preview_file")) &&
        automationToolsAllowed(tool.function.name)
    );
    // The full toolkit an ordinary build turn gets: everything the previous
    // filter allowed, minus the plan-writing tools and the chat transition tool.
    const buildTools = allTools.filter(tool => {
      const { name } = tool.function;
      if (isPlanTool(name) || name === START_PLANNING_TOOL || name === START_BUILD_TOOL)
        return false;
      // Ending a chase only means something while one is running; an ordinary
      // run must not be able to report a goal it is not chasing.
      if (name === REPORT_GOAL_TOOL && !goalRun) return false;
      // An inbound-email run is untrusted input from a stranger, so it gets
      // a strict allowlist instead of the full workspace toolkit.
      if (options.emailReply) return emailReplyAllowsTool(name);
      if (
        options.channel !== "telegram" &&
        (name === "present_file" || name === "send_progress_update")
      )
        return false;
      // The gated identity tools belong to personal agents only.
      if (
        !options.agentChat &&
        (name === "request_purchase" || name === "send_agent_email")
      )
        return false;
      if (!automationToolsAllowed(name)) return false;
      return true;
    });
    // Chat mode is research-only: no tool that can change anything, plus the
    // single transition tool that hands an action request to planning.
    const chatTools = allTools.filter(tool =>
      chatModeAllowsTool(tool.function.name)
    );
    // The planning phase reuses the /ultraplan allowlist: read-only research
    // plus the two plan-writing tools. This is also the strict allowlist an
    // explicit /ultraplan turn gets, so the plan can never change anything.
    const planTools = allTools.filter(tool =>
      ultraplanAllowsTool(tool.function.name)
    );
    const toolsForMode = (): GatewayToolDefinition[] => {
      if (ultraplan) return planTools;
      if (!modesEnabled) return buildTools;
      if (agentMode === "chat") return chatTools;
      if (agentMode === "plan") return planTools;
      return buildTools;
    };
    let agentTools = toolsForMode();
    const memoriesLine = await listRecentMemoriesForPrompt(
      ownerId,
      8,
      options.agentChat ? { agentId: options.agentChat.profile.id } : undefined
    );
    // Skills by name and description only - the body of a skill stays out of
    // the prompt and is loaded on demand through read_skill, so a library of
    // a dozen skills costs a dozen short lines until one is actually needed.
    const skillsLine = await listSkillsForPrompt(ownerId);
    // Personal agents see their own approval state (what of theirs is still
    // waiting on the user, and how the last few were decided) and get the
    // identity block; the default assistant's prompt stays unchanged.
    const agentIdentityLine = options.agentChat
      ? agentIdentityPromptBlock(
          options.agentChat,
          await describeApprovalsForPrompt(
            ownerId,
            options.agentChat.profile.id
          )
        )
      : "";
    const systemMessage = (): GatewayChatMessage => {
      return {
        role: "system",
        content: WORKSPACE_AGENT_PROMPT.replace("{{memories}}", memoriesLine)
          .replace("{{skills}}", skillsLine)
          .replace("{{agent_identity}}", agentIdentityLine)
          .replace(
            "{{mode}}",
            agentMode === "chat" ? buildChatModePromptBlock() : ""
          )
          .replace("{{connectors}}", connectorStatusLine(connected, expired))
          .replace("{{deployments}}", deploymentsLine)
          .replace("{{environment_variables}}", environmentVarsLine)
          .replace(
            "{{style}}",
            communicationStyle
              ? `The user's saved preferred communication style: "${communicationStyle}" - follow it in every reply.`
              : ""
          )
          .replace("{{language}}", formatLanguageForPrompt(accountLanguage))
          .replace(
            "{{personality}}",
            formatPersonalityForPrompt(personality)
          )
          .replace(
            "{{personalisation}}",
            formatPersonalisationForPrompt(personalisation)
          )
          .replace("{{user}}", userLine)
          .replace(
            "{{channel}}",
            options.channel === "telegram"
              ? "Telegram - the user only sees the messages you send, not your tool activity. Telegram renders plain text only: never use markdown formatting of any kind (no headings, bold, italics, strikethrough, code blocks, tables, or [label](url) links) - write plain sentences, paste raw URLs, and use plain hyphens or numbers when a list helps"
              : "the Nova web app - the user sees your tool activity live as you work"
          )
          .replace(
            "{{now}}",
            formatCurrentTimeForPrompt({
              timezone: effectiveScheduleTimezone,
              locationLabel: sharedLocationLabel,
            })
          )
          .replace(
            "{{progress_updates}}",
            options.channel === "telegram"
              ? `- Keep the user posted on Telegram, and own the ETA while you work. Over Telegram the user sees only the messages you send - none of your tool activity. No confirmation is sent for you automatically anymore: when the task will take more than a few seconds, your first send_progress_update should be a brief acknowledgment with an honest time estimate, then go straight to work - but for a quick question or greeting, just answer it directly. From then on the estimate is yours to maintain: keep sending short updates at a steady rhythm as you work - after each meaningful step completes, and never let more than a minute or so pass in silence on a long run - and whenever reality diverges from your estimate, say so and send the revised range ("taking longer than expected - about 2 more minutes", "nearly there, ~20 seconds"). Tell the user immediately when you hit a blocker - saying whether you are solving it yourself or need something from them - and whether it changes the ETA. Use send_progress_update for every note, keep each one brief, and never send a "done" summary until the work actually is done. When you create or meaningfully update a file worth showing - not only ones the user explicitly asked for - present it with present_file on your own initiative so they can view or download it right in the chat.`
              : "- In the web app the user watches your tool activity live as you work, so skip interim progress notes and just do the work - send_progress_update and present_file are Telegram-only and are not available here. Tell the user about a blocker or a revised expectation in your final reply instead of pinging mid-run, and deliver the finished work with end_turn as usual."
          ),
      };
    };

    const imageParts = (options.imageAttachments ?? []).filter(uri =>
      uri.startsWith("data:image/")
    );
    let visionActive = imageParts.length > 0;
    // False once a model has rejected images: the browse tool then stops
    // attaching its desktop screenshots, and the workspace files it saves
    // become the only record of what the agent saw.
    let visionSupported = true;
    // The model sees the attachment note; the persisted user bubble keeps the
    // clean text the user actually typed (Telegram concatenates its note into
    // the text instead, which is fine there since the user turn is not shown).
    // `/ultraplan` adds its planning directive to the model's turn only - the
    // persisted user bubble keeps the clean command the user typed.
    const modelInput = goal
      ? `${content}\n\n${buildGoalInstruction(goal.objective, options.channel, {
          segments: goal.segments,
          maxSegments: MAX_GOAL_SEGMENTS,
        })}`
      : ultraplan
        ? `${content}\n\n${buildUltraplanInstruction(ultraplan.task, options.channel)}`
        : planApprovalAccepted
          ? `${content}\n\n${buildBuildModeInstruction(chatId, options.channel)}`
          : agentMode === "plan"
            ? `${content}\n\n[PLAN MODE]\nThis conversation is waiting for explicit approval. Stay read-only except for researching and creating or editing the plan. An ordinary follow-up, the word “approved,” or an automatic continuation is NOT approval. Do not carry out implementation or other workspace changes. ${planApprovalRejected ? "The prior approval was stale and did not authorize changes. Refresh the plan from current workspace state, explain the mismatch, and wait for a fresh approval." : "Only the explicit plan approval controls in the web app can authorize implementation."}`
            : content;
    const modelContent = options.uploadContext
      ? `${modelInput}${options.uploadContext}`
      : modelInput;
    const currentTurn: GatewayChatMessage = {
      role: "user",
      content: visionActive
        ? [
            { type: "text" as const, text: modelContent },
            ...imageParts.map(uri => ({
              type: "image_url" as const,
              image_url: { url: uri },
            })),
          ]
        : modelInput,
    };
    /**
     * Give the model the conversation so far. Without this, every incoming
     * message started a brand-new chat from the model's point of view - no
     * memory of anything said a moment earlier, only whatever it could infer
     * by re-reading the workspace. The current turn's user message was
     * already persisted above, so history already ends with it as the last
     * row; that last row is swapped out below for the vision-aware version
     * when images are attached. Tool-activity rows are internal bookkeeping
     * (raw JSON, re-emitted per state change) and are never real turns, so
     * they're filtered out; the count is capped so very long chats don't
     * blow the model's context window.
     */
    const MAX_HISTORY_MESSAGES = 60;
    // A run also persists the narration it writes before each tool call, so a
    // settled turn can be several assistant rows in a row ("let me check" then
    // the reply). Merge consecutive same-role rows back into one turn: the
    // gateway validates role alternation and rejects two assistant messages
    // back to back, and joined they read as the single reply they were.
    // A citations row is bookkeeping the reader must not see as a bubble, but
    // its sources still belong to the model's context: on the web channel
    // they live only in that row, so a follow-up like "open citation 2" would
    // have no number-to-URL mapping to resolve. Fold each row's list into the
    // reply it names (as plain numbered text, never the marker itself), the
    // way the inline block used to travel inside the reply. Only assistant
    // rows count - user text opening with the marker is the user's words.
    const citationsByReply = new Map<number, string>();
    for (const message of priorMessages) {
      if (message.role !== "assistant") continue;
      const record = parseCitationsMessage(message.content);
      if (record) citationsByReply.set(record.replyId, citationsContextText(record.citations));
    }
    const historyTurns: GatewayChatMessage[] = [];
    for (const message of priorMessages
      .filter(
        m =>
          !m.content.startsWith(TOOL_ACTIVITY_MESSAGE_PREFIX) &&
          !m.content.startsWith(SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX) &&
          !m.content.startsWith(AGENT_MODE_MESSAGE_PREFIX) &&
          !m.content.startsWith(PLAN_APPROVAL_STATE_MESSAGE_PREFIX) &&
          !m.content.startsWith(FOLLOW_UP_MESSAGE_PREFIX) &&
          !m.content.startsWith(GOAL_MESSAGE_PREFIX) &&
          !m.content.startsWith(SCHEDULE_CLARIFICATION_MESSAGE_PREFIX) &&
          // Citations rows are assistant bookkeeping; a user message that
          // merely opens with the marker is the user's words and stays in
          // history, matching how the client renders it.
          !(m.role === "assistant" && m.content.startsWith(CITATIONS_MESSAGE_PREFIX))
      )
      .slice(-MAX_HISTORY_MESSAGES)) {
      const turn: GatewayChatMessage = {
        role: message.role as "user" | "assistant",
        content: message.content,
      };
      // Attach this reply's sources to its own turn before same-role merging
      // can blend it with neighbouring narration rows.
      if (message.role === "assistant") {
        const sources = citationsByReply.get(message.id);
        if (sources) turn.content = `${turn.content}\n\n${sources}`;
      }
      const previous = historyTurns[historyTurns.length - 1];
      if (previous && previous.role === turn.role)
        previous.content = `${previous.content}\n\n${turn.content}`;
      else historyTurns.push(turn);
    }
    // On a team hand-off turn the user's message is NOT the last persisted
    // row (a teammate's reply is), so the internal note is added as its own
    // model-visible turn instead of overwriting history; role alternation is
    // kept by folding it into a trailing user row when one exists.
    // A caller that passed `persistedUserMessage` did write this turn's row
    // itself - an inbound email writes the mail - so history ends with this
    // turn and the model-facing version replaces it. Appending there would
    // send the same content twice: the mail row, plus a prompt that already
    // carries that mail.
    if (
      historyTurns.length &&
      (options.persistUserMessage !== false ||
        options.persistedUserMessage !== undefined)
    )
      historyTurns[historyTurns.length - 1] = currentTurn;
    else if (
      historyTurns.length &&
      historyTurns[historyTurns.length - 1].role === "user" &&
      typeof currentTurn.content === "string"
    ) {
      const lastTurn = historyTurns[historyTurns.length - 1];
      lastTurn.content = `${lastTurn.content}\n\n${currentTurn.content}`;
    } else historyTurns.push(currentTurn);
    const messages: GatewayChatMessage[] = [systemMessage(), ...historyTurns];

    /**
     * Goal-chase state for this run. `goalOutcome` is set once the model says
     * how the chase ended (through report_goal) - until then an end_turn is a
     * round report, and the chase continues. `goalContinuations` counts how
     * many times this run has been sent back to work, which is what bounds a
     * model that keeps trying to stop.
     */
    let goalOutcome: GoalOutcome | null = null;
    let goalContinuations = 0;
    const handledGoalOutcomes = new Set<string>();

    // /stop support: a stop request recorded after the run started aborts the
    // run at the next safe point (round boundary or between tool calls).
    const runStartedAt = options.stopRequestedAfter ?? await getDatabaseTime();
    await options.onStarted?.();
    const stopRun = async () => {
      const stoppedReply =
        "⏹️ Stopped - this run was cancelled at your request.";
      // Stopping ends the chase, not just this run: recording the goal as
      // unfinished keeps the user's next message from silently resuming work
      // they just cancelled.
      if (goalRun && goal && !goalOutcome)
        await recordGoalState(ownerId, chatId, {
          ...goal,
          status: "unfinished",
        });
      await options.onChunk?.(stoppedReply);
      const message = await persistAssistant(stoppedReply);
      return { message, actions: [], outOfBudget: false };
    };

    // /stop must be able to end a run mid-response, not only between rounds:
    // the chunk stream is polled for stop requests and aborts the in-flight
    // completion so a long reply stops almost immediately.
    // A stop served by this instance is answered from memory; anything else is
    // left to the database poll.
    const stopRequested = async () =>
      hasLocalAgentStopAfter(ownerId, chatId, runStartedAt) ||
      hasAgentStopAfter(ownerId, chatId, runStartedAt).catch(() => false);

    const stopController = new AbortController();
    let lastStopCheckMs = 0;
    let lastStopDbCheckMs = 0;
    const checkStopMidStream = () => {
      if (stopController.signal.aborted) return;
      const now = Date.now();
      if (hasLocalAgentStopAfter(ownerId, chatId, runStartedAt)) {
        stopController.abort();
        return;
      }
      if (now - lastStopCheckMs < 250) return;
      lastStopCheckMs = now;
      if (now - lastStopDbCheckMs < STOP_DB_POLL_MS) return;
      lastStopDbCheckMs = now;
      void hasAgentStopAfter(ownerId, chatId, runStartedAt)
        .then(stop => {
          if (stop) stopController.abort();
        })
        .catch(() => {});
    };

    let reply = "";
    let streamedReplyChars = 0;
    let recoveredCallCount = 0;
    // The follow_up tool's accepted suggestions for this run - the latest
    // call wins. They are persisted beneath the closing reply further down
    // as an internal ledger row the web client renders as tappable chips.
    let suggestedFollowUps: string[] = [];
    // The web sources this run consulted (research reports, pages opened with
    // browse), collected as the tools run and rendered as one citation list
    // at the bottom of the reply delivered below.
    const citations = new RunCitations();
    // Coder-delegation guard: one nudge per run when the agent writes
    // substantial code itself without ever calling the editor.
    let codeTaskUsed = false;
    let coderNudgeSent = false;
    let specialistDown = false;
    let coderNudgePending = false;
    let coderNudgeFile = "";
    // Specialist-down self-coding gate: a run that ends with the editor down
    // leaves a pending acceptance marker; until the user accepts in a LATER
    // turn (recorded via accept_own_coding), non-trivial create_file and
    // edit_file calls are blocked by the tool executor itself.
    const ownCodingGate: OwnCodingGate = {
      chatId,
      blocked: false,
      awaitingAcceptance: false,
      specialistDownThisRun: false,
    };
    const priorAcceptance = await readSpecialistAcceptance(ownerId, chatId);
    if (priorAcceptance === "pending") {
      ownCodingGate.blocked = true;
      ownCodingGate.awaitingAcceptance = true;
    }
    // Set when a tool call outlasts the deadline mid-round: the round loop
    // must stop without refreshing state or starting another gateway round.
    let closedByDeadline = false;
    // follow_up call ids already processed this run: end_turn breaks the call
    // loop, and the scan after it re-walks the round's calls, so a call must
    // never be recorded twice.
    const handledFollowUps = new Set<string>();
    /**
     * Handles a follow_up call: normalizes the proposed next actions and
     * stores them to be persisted under the closing reply. Like end_turn it
     * is a local control call - no side effects and no budget cost. A call
     * with nothing usable is answered with a correction instead of storing
     * an empty list, and the latest usable call of the run wins.
     */
    const recordFollowUps = async (call: GatewayToolCall) => {
      if (call.name !== "follow_up" || handledFollowUps.has(call.id)) return;
      handledFollowUps.add(call.id);
      let followUps: string[] = [];
      try {
        const parsed = JSON.parse(call.arguments || "{}") as {
          follow_ups?: unknown;
        };
        followUps = normalizeFollowUps(parsed?.follow_ups);
      } catch {
        // Malformed arguments propose nothing.
      }
      if (!followUps.length) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content:
            "No follow-up suggestions were stored from this call: follow_ups was empty or unusable. Call follow_up again with one to three short next actions, or skip it and finish with end_turn.",
        });
        return;
      }
      suggestedFollowUps = followUps;
      await emitTool({
        id: call.id,
        name: call.name,
        state: "completed",
        args: { arguments: call.arguments.slice(0, 500) },
        summary: `Suggested ${followUps.length} follow-up${
          followUps.length === 1 ? "" : "s"
        } for the user to tap.`,
      });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: `Stored these follow-up suggestions to show as tappable buttons under your reply: ${followUps.join(
          "; "
        )}. Do not list them again in your end_turn reply.`,
      });
    };
    /**
     * Records how a goal chase ended. Like follow_up and end_turn it is a local
     * control call - no side effects in the workspace and no budget cost - and
     * the round is scanned for it before the calls are dispatched, so the order
     * the model wrote it in relative to end_turn cannot decide whether the
     * chase closes. The ledger row it writes is what stops the next run from
     * picking the goal back up.
     */
    const recordGoalOutcome = async (call: GatewayToolCall) => {
      if (
        !goalRun ||
        !goal ||
        call.name !== REPORT_GOAL_TOOL ||
        handledGoalOutcomes.has(call.id)
      )
        return;
      handledGoalOutcomes.add(call.id);
      let outcome: GoalOutcome = "blocked";
      let detail = "";
      try {
        const parsed = JSON.parse(call.arguments || "{}") as {
          outcome?: unknown;
          detail?: unknown;
        };
        if (parsed?.outcome === "met") outcome = "met";
        if (typeof parsed?.detail === "string") detail = parsed.detail.trim();
      } catch {
        // Malformed arguments end the chase as blocked: the model did not give
        // usable evidence that the goal was reached.
      }
      goalOutcome = outcome;
      await recordGoalState(ownerId, chatId, {
        ...goal,
        status: outcome === "met" ? "met" : "unfinished",
      });
      await emitTool({
        id: call.id,
        name: call.name,
        state: "completed",
        args: { arguments: call.arguments.slice(0, 500) },
        summary:
          outcome === "met"
            ? `Goal met${detail ? `: ${detail}` : "."}`
            : `Goal could not be finished unaided${detail ? `: ${detail}` : "."}`,
      });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content:
          outcome === "met"
            ? "Recorded: the goal is met and the chase is over. Finish with end_turn and your final report."
            : "Recorded: the chase is over and the user will be told you are blocked. Finish with end_turn and say plainly what you need from them.",
      });
    };
    for (let round = 0; ; round += 1) {
      if (round > 0 && (await stopRequested())) return stopRun();
      // A deploy or long research can consume nearly the whole request
      // budget. Starting another gateway round this close to the maxDuration
      // limit risks the function being killed before the reply persists -
      // close the run with a model-written status instead.
      if (
        round > 0 &&
        Date.now() + FINAL_ROUND_MIN_REMAINING_MS > deadlineAtMs
      ) {
        reply = await composeDeadlineClose();
        streamedReplyChars = 0;
        // The run stops because a follow-up round would not fit - the task is
        // unfinished (the model never called end_turn), not complete. Mark it
        // out of budget so the runner chains the continuation the closing
        // status promises; without this the run closed as "completed" and the
        // work silently stopped here instead of resuming in a fresh segment.
        closedByDeadline = true;
        break;
      }
      let streamedThisRound = 0;
      // The desktop captures this round's browse calls took, attached to the
      // model's next round as vision input.
      const screenshotsThisRound: DesktopCapture[] = [];
      const emitChunk = options.onChunk
        ? (chunk: string) => {
            streamedThisRound += chunk.length;
            streamedRunText += chunk;
            options.onChunk?.(chunk);
            checkStopMidStream();
          }
        : undefined;
      let result: Awaited<ReturnType<typeof chatWithGatewayRetry>>;
      // This round's thinking block: reasoning-capable models stream their
      // private reasoning (reasoning_content) before the answer or tool
      // calls. It surfaces live as a collapsible "Thinking" block via the
      // tool-activity pipeline (persisted like any activity, so a page
      // reload replays it), and closes when the round settles.
      let reasoningThisRound = "";
      let reasoningLastLiveAt = 0;
      let reasoningLastPersistAt = 0;
      // Two independent chains. Live delivery never waits on the ledger write,
      // so a slow database hop cannot delay what the user is watching; the
      // ledger chain still serializes its own writes, so a later row can never
      // be recorded before an earlier one and read back out of order.
      let thinkingLive: Promise<unknown> = Promise.resolve();
      let thinkingLedger: Promise<unknown> = Promise.resolve();
      const settleThinking = () => Promise.all([thinkingLive, thinkingLedger]);
      const flushThinking = (state: "running" | "completed") => {
        if (!reasoningThisRound) return;
        const now = Date.now();
        const tool: WorkspaceToolActivity = {
          id: `thinking-${round}`,
          name: "thinking",
          state,
          args: {},
          detail: reasoningThisRound.slice(0, THINKING_DETAIL_LIMIT),
          ...(state === "completed"
            ? { summary: "The model's thinking for this step." }
            : {}),
        };
        if (
          state === "completed" ||
          now - reasoningLastLiveAt >= THINKING_LIVE_INTERVAL_MS
        ) {
          reasoningLastLiveAt = now;
          thinkingLive = thinkingLive
            .then(() => options.onEvent?.({ type: "tool", tool }))
            .catch(() => {});
        }
        if (
          state === "completed" ||
          now - reasoningLastPersistAt >= THINKING_PERSIST_INTERVAL_MS
        ) {
          reasoningLastPersistAt = now;
          thinkingLedger = thinkingLedger
            .then(() =>
              appendChatMessageForUser(ownerId, {
                chatId,
                role: "assistant",
                content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify(tool)}`,
              })
            )
            .catch(error => {
              console.error("[Thinking] failed to persist", error);
            });
        }
      };
      const onReasoning = (chunk: string) => {
        reasoningThisRound += chunk;
        flushThinking("running");
        // Thinking is streamed generation too: poll here as well, so a stop
        // pressed during a long reasoning phase ends it just as promptly as
        // one pressed mid-reply.
        checkStopMidStream();
      };
      const runChatRound = () =>
        chatWithGatewayRetry(ownerId, messages, {
          tools: agentTools,
          ...(emitChunk ? { onChunk: emitChunk } : {}),
          onReasoning,
          signal: stopController.signal,
          deadlineAtMs,
          retryState,
          ...(visionActive ? { visionActive: true } : {}),
          // The route was resolved once before the loop: rounds and retries
          // reuse it instead of hitting the database again.
          customModel,
          // The chat's selected model; the gateway gates premium ids on the
          // owner's plan and maps them to their upstream model id.
          ...(chatModel ? { model: chatModel } : {}),
          // The chat's selected deep-thinking effort, applied on
          // reasoning-capable models.
          ...(chatEffort ? { effort: chatEffort } : {}),
        });
      // Rounds after the first are raced against the deadline: a slow LLM
      // round can take up to the client's own 120s timeout, which used to
      // run past the budget between the round-level checks until Vercel
      // killed the whole task with no reply. Round 0 is bounded by the
      // gateway client's own request timeouts and may still need to run
      // with a nearly-expired budget so its tool calls can be skipped and
      // reported rather than vanishing.
      try {
        // Round 0 with the budget already gone still runs directly so its
        // tool calls can be reported as skipped; otherwise every round is
        // raced, bounding slow or retrying gateway rounds by the deadline.
        result =
          round === 0 && deadlineAtMs - Date.now() <= 0
            ? await runChatRound()
            : await raceToolDeadline(runChatRound, deadlineAtMs);
      } catch (error) {
        if (error instanceof RunDeadlineExceeded) {
          flushThinking("completed");
          await settleThinking();
          reply = await composeDeadlineClose();
          streamedReplyChars = 0;
          closedByDeadline = true;
          break;
        }
        if (stopController.signal.aborted && (await stopRequested())) {
          flushThinking("completed");
          await settleThinking();
          return stopRun();
        }
        if (!visionActive) {
          // A terminal gateway error must not leave the thinking block
          // stuck in its running state.
          flushThinking("completed");
          await settleThinking();
          modelCallFailed = true;
          throw error;
        }
        // A model without vision rejects image parts outright: drop the
        // attachment instead of failing the run, and let the model say so.
        // Nothing more may be attached for the rest of the run either - a
        // browse screenshot the model cannot read would just fail every
        // later round the same way.
        visionActive = false;
        visionSupported = false;
        // The message carrying the images is not necessarily messages[1] any
        // more - prior chat history adds earlier "user" rows, and a browse
        // capture rides in as a user turn of its own - so target the *last*
        // user turn that actually has content parts. Rewriting a plain text
        // turn here would throw away a nudge instead of an image.
        const userIndex = messages.findLastIndex(
          m => m.role === "user" && Array.isArray(m.content)
        );
        if (userIndex >= 0) {
          const parts = messages[userIndex]
            .content as GatewayChatMessageContentPart[];
          const text = parts
            .filter(part => part.type === "text")
            .map(part => part.text)
            .join("\n\n");
          messages[userIndex] = {
            role: "user",
            content: `${text || modelContent}\n\n⚠️ (This model cannot view image attachments, so the uploaded image is not visible here - it is still saved in the workspace. Say so plainly and work from what the user says.)`,
          };
        }
        try {
          result =
            round === 0 && deadlineAtMs - Date.now() <= 0
              ? await runChatRound()
              : await raceToolDeadline(runChatRound, deadlineAtMs);
        } catch (error) {
          if (error instanceof RunDeadlineExceeded) {
            flushThinking("completed");
            await settleThinking();
            reply = await composeDeadlineClose();
            streamedReplyChars = 0;
            closedByDeadline = true;
            break;
          }
          modelCallFailed = true;
          throw error;
        }
      }
      // Drain the queue before the round's tool calls or reply so the
      // settled thinking block is persisted before anything follows it.
      flushThinking("completed");
      await settleThinking();
      // Kimi K3-family routes (Pollinations passthrough to Moonshot, or a
      // BYOK Moonshot endpoint) require the assistant message to be
      // replayed verbatim on the next round - reasoning_content included -
      // or the multi-turn/tool-call continuation is rejected. Keyed off
      // the route that actually served this round (result.model), so a
      // fallback hop's reply never carries another provider's field.
      const replayReasoning =
        result.reasoning && isKimiK3Model(result.model)
          ? result.reasoning
          : undefined;
      // Recover a tool call the model wrote out as text: run it as a real
      // call so the action executes instead of dumping raw JSON on the user.
      const recoveredCall =
        result.toolCalls.length === 0 && recoveredCallCount < 2
          ? toolCallWrittenAsText(result.text, agentTools)
          : undefined;
      if (recoveredCall) {
        recoveredCallCount += 1;
        console.info(
          "[Workspace agent] recovered a tool call written as text:",
          recoveredCall.name
        );
      }
      if (result.toolCalls.length === 0 && !recoveredCall) {
        // A plain reply does NOT end the run - only end_turn does. Keep the
        // text as the running draft (it may still become the final reply if
        // the model ends without one) and nudge the model to either finish
        // explicitly or keep working.
        reply = result.text || "";
        streamedReplyChars = streamedThisRound;
        draftReply = result.text || "";
        draftStreamedChars = streamedThisRound;
        messages.push({
          role: "assistant",
          content: result.text || null,
          ...(replayReasoning
            ? { reasoning_content: replayReasoning }
            : {}),
        });
        messages.push({
          role: "user",
          content: `${END_TURN_NUDGE_PREFIX} Your turn has not ended: a plain reply does not finish this run. If the user's request is fully complete, call end_turn now with your complete final reply in the 'reply' argument. Otherwise continue the work with your next tool call - do not repeat your previous answer.`,
        });
        continue;
      }
      const calls =
        result.toolCalls.length > 0
          ? result.toolCalls
          : [
              {
                id: `recovered-${Date.now()}`,
                name: recoveredCall!.name,
                arguments: recoveredCall!.arguments,
              },
            ];
      messages.push({
        role: "assistant",
        content: result.text || null,
        ...(replayReasoning ? { reasoning_content: replayReasoning } : {}),
        tool_calls: calls.map(call => ({
          id: call.id,
          type: "function" as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      });
      lastRoundSummaries = [];
      // Keep the ledger in the order the user watched: the line that announced
      // the tools, then the tools themselves. A round that ends the turn
      // (end_turn) persists its text as the turn's reply further down, and a
      // recovered call is the model's malformed JSON rather than chat text -
      // neither of those is narration.
      if (
        !calls.some(call => call.name === "end_turn") &&
        !recoveredCall &&
        result.text.trim()
      )
        await persistRoundText(result.text);
      // report_goal may be written before or after end_turn in the same round,
      // and the end_turn branch below breaks the call loop - so the round is
      // scanned for it first, and the order the model wrote the two calls in
      // cannot decide whether the chase closes.
      for (const call of calls) await recordGoalOutcome(call);
      for (const call of calls) {
        // The explicit end of the turn. It is a local control call - no side
        // effects, no budget cost - so it is honored even when the run
        // budget is gone; blocking it would lose the reply the model already
        // wrote. The final reply prefers the explicit 'reply' argument, then
        // the text of this round, then the last text-only draft.
        if (call.name === "end_turn") {
          let endTurnReply = "";
          try {
            const parsed = JSON.parse(call.arguments || "{}") as {
              reply?: unknown;
            };
            if (typeof parsed?.reply === "string")
              endTurnReply = parsed.reply.trim();
          } catch {
            // Malformed arguments fall through to the streamed/draft text.
          }
          const roundText = (result.text || "").trim();
          if (endTurnReply) {
            reply = endTurnReply;
            // The explicit reply may restate text that already streamed
            // token-by-token (the draft the model echoed into end_turn) -
            // re-emitting it would duplicate what the user watched appear.
            streamedReplyChars = streamedRunText.endsWith(endTurnReply)
              ? endTurnReply.length
              : 0;
          } else if (roundText) {
            reply = roundText;
            streamedReplyChars = streamedThisRound;
          } else if (draftReply) {
            reply = draftReply;
            streamedReplyChars = draftStreamedChars;
          } else {
            reply = "";
            streamedReplyChars = 0;
          }
          // A goal chase does not end on end_turn. Until the model reports a
          // goal outcome, this round's text is a progress report: it is
          // persisted as its own message - the user follows a long chase round
          // by round - and the run goes back to work instead of stopping.
          if (goalRun && !goalOutcome && goalContinuations < MAX_GOAL_CONTINUATIONS) {
            goalContinuations += 1;
            if (reply.trim()) await persistRoundText(reply);
            reply = "";
            streamedReplyChars = 0;
            draftReply = "";
            draftStreamedChars = 0;
            messages.push({
              role: "user",
              content: buildGoalContinuationPrompt(goal?.objective ?? ""),
            });
            break;
          }
          endTurnCalled = true;
          break;
        }
        // The model proposes the next actions to show under its reply. A
        // local control call like end_turn: no side effects and no budget
        // cost, so it is honored even when the run budget is gone.
        if (call.name === "follow_up") {
          await recordFollowUps(call);
          continue;
        }
        // report_goal was handled by the round's pre-scan, which runs before
        // this dispatch so the tool still counts when the model wrote it after
        // end_turn. Only the not-a-goal-run correction is left for here.
        if (call.name === REPORT_GOAL_TOOL) {
          if (!goalRun)
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: `${REPORT_GOAL_TOOL} is only available while this conversation is chasing a goal.`,
            });
          continue;
        }
        // The chat-mode model hands an action request over to planning. This is
        // a local control call like end_turn: no side effects and no budget
        // cost. It records the task, flips the rest of this run into planning
        // mode (the strict /ultraplan allowlist plus the plan-writing tools),
        // and tells the model to draft the plan; the user's reply to that plan
        // enters build on a later turn.
        if (call.name === START_PLANNING_TOOL) {
          let plannedTask = "";
          try {
            const parsed = JSON.parse(call.arguments || "{}") as {
              task?: unknown;
            };
            if (typeof parsed?.task === "string") plannedTask = parsed.task.trim();
          } catch {
            // Malformed arguments fall back to an empty task; the planning
            // instruction then still plans from the conversation.
          }
          if (modesEnabled && agentMode === "chat") {
            agentMode = "plan";
            activePlanId = newPlanId();
            agentTools = toolsForMode();
            await recordAgentMode(ownerId, chatId, "plan");
            await recordPlanApprovalState(ownerId, chatId, {
              status: "pending",
              planId: activePlanId,
            });
            await emitTool({
              id: call.id,
              name: call.name,
              state: "completed",
              args: { arguments: call.arguments.slice(0, 500) },
              summary:
                "Switching to planning mode to research the task and draft a plan.",
            });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content:
                "Planning mode is now active. Research the task with the read-only tools you now have and draft the plan with create_plan. A later ordinary message is not approval; only an explicit approval from the web plan controls will unlock build tools.",
            });
            messages.push({
              role: "user",
              content: buildUltraplanInstruction(plannedTask, options.channel, {
                auto: true,
              }),
            });
            continue;
          }
          // Defensive: the tool only exists in chat mode, but never leave a
          // tool call unanswered if it somehow arrives elsewhere.
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: `${START_PLANNING_TOOL} is only available in chat mode.`,
          });
          continue;
        }
        // The chat-mode model decides a request is small and unambiguous, so it
        // skips planning and builds now. Also a local control call: it records
        // the task, flips the rest of this run into build mode with the full
        // toolkit, and tells the model to get on with the work.
        if (call.name === START_BUILD_TOOL) {
          let buildTask = "";
          try {
            const parsed = JSON.parse(call.arguments || "{}") as {
              task?: unknown;
            };
            if (typeof parsed?.task === "string") buildTask = parsed.task.trim();
          } catch {
            // Malformed arguments fall back to the conversation's request; the
            // build instruction then works from the thread.
          }
          if (modesEnabled && agentMode === "chat") {
            agentMode = "build";
            agentTools = toolsForMode();
            await recordAgentMode(ownerId, chatId, "build");
            await emitTool({
              id: call.id,
              name: call.name,
              state: "completed",
              args: { arguments: call.arguments.slice(0, 500) },
              summary:
                "Skipping planning and building right away.",
            });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content:
                "Build mode is now active. Carry out the task end-to-end with the full toolkit and verify the work before you finish.",
            });
            if (buildTask) {
              messages.push({
                role: "user",
                content: `[BUILD mode]\nThe user's request is small enough that planning was skipped. Do this now, end-to-end, using the full toolkit: ${buildTask}`,
              });
            }
            continue;
          }
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: `${START_BUILD_TOOL} is only available in chat mode.`,
          });
          continue;
        }
        if (await stopRequested()) return stopRun();
        // The budget is already gone (or too short for this call to finish):
        // starting it would begin its side effects - a file write, a deploy -
        // after the run has effectively ended, and a long call would only be
        // interrupted mid-flight. Skip it, record why, and close the run
        // instead, so the next segment starts it with a fresh budget.
        if (Date.now() >= deadlineAtMs - requiredBudgetFor(call.name)) {
          const skipped = `${call.name} was skipped because the request budget ran out before it could start.`;
          await emitTool({
            id: call.id,
            name: call.name,
            state: "failed",
            args: { arguments: call.arguments.slice(0, 500) },
            summary: skipped,
          });
          reply = await composeDeadlineClose(call.name, false);
          streamedReplyChars = 0;
          closedByDeadline = true;
          break;
        }
        // A third identical failing call is the model stuck in a loop, not
        // recovery: the identical call is guaranteed to fail the same way,
        // burning rounds (and, in the screenshot case, the whole run budget)
        // without moving the task forward. Refuse to execute it and hand
        // back the original failure text so the model either changes the
        // call to address the actual cause or ends the turn and tells the
        // user what failed.
        const attemptKey = `${call.name}:${call.arguments.slice(0, 2000)}`;
        // Full arguments, not the truncated attemptKey: two long calls that differ
        // only past the prefix must not resolve each other's failures.
        const resolveKey = `${call.name}\u0000${call.arguments}`;
        const priorAttempt = failedAttempts.get(attemptKey);
        if (priorAttempt !== undefined && priorAttempt.count >= 2) {
          const refusal =
            `${REPEATED_FAILURE_PREFIX} This exact ${call.name} call has already failed twice in this run: ${priorAttempt.firstFailure} ` +
            `Repeating the identical call cannot change the outcome. Diagnose the actual cause from that failure text, change the call accordingly, or call end_turn now and tell the user plainly what failed, why, and what was completed.`;
          await emitTool({
            id: call.id,
            name: call.name,
            state: "failed",
            args: { arguments: call.arguments.slice(0, 500) },
            summary:
              "Refused: this identical call already failed twice in this run.",
          });
          lastRoundSummaries.push(
            `Failed: ${call.name} - refused, the identical call already failed twice.`
          );
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: refusal,
          });
          continue;
        }
        await emitTool({
          id: call.id,
          name: call.name,
          state: "running",
          args: { arguments: call.arguments.slice(0, 500) },
        });
        let execution: ToolExecution;
        try {
          execution = await raceToolDeadline(async () => {
            // Wake the machine only when THIS call needs the live filesystem.
            // A research, memory, or skills call runs with no sandbox at all:
            // the wake starts here (not at run start) so a run that never
            // touches files never boots one. Once a file/folder/plan op,
            // run_bash, or the editor has woken it, later calls in the same
            // run reuse the same machine through the idempotent wakeSandbox().
            const sandbox = toolNeedsSandbox(call.name)
              ? await wakeSandbox()
              : undefined;
            return executeWorkspaceTool(
              ownerId,
              computer,
              call,
              detail => {
                // Progress updates stream live to the open chat only - they are
                // not persisted, so long research runs don't flood the archive.
                Promise.resolve(
                  options.onEvent?.({
                    type: "tool",
                    tool: {
                      id: call.id,
                      name: call.name,
                      state: "running",
                      args: { arguments: call.arguments.slice(0, 500) },
                      detail,
                    },
                  })
                ).catch(() => {});
              },
              sandbox,
              ownCodingGate,
              options.channel,
              deadlineAtMs,
              chatId,
              // The editor specialist's own tool calls stream as real
              // activity rows: emitted live to the open chat AND persisted
              // through emitTool, so they read back from the ledger exactly
              // like the agent's own tool calls.
              subTool => emitTool(subTool),
              options.agentChat,
              (options.channel === "web" || options.channel === "telegram") &&
                !options.agentChat &&
                options.scheduleUserMessage !== undefined
                ? {
                    userMessage: options.scheduleUserMessage,
                    timezone: effectiveScheduleTimezone,
                    clarification: pendingScheduleClarification,
                  }
                : undefined,
              async desktop => {
                if (recordingClosed ||
                    desktop.sandboxId !== computer.workspace.browserSandboxId) return;
                if (recordingStart) return recordingStart;
                recordingStart = (async () => {
                  const started = await startDesktopRecording(desktop);
                  if (recordingClosed) {
                    if (started) await raceToolDeadline(() => stopDesktopRecording(started), Date.now() + 2000).catch(() => undefined);
                    return;
                  }
                  recording = started;
                  if (recording && firstBrowse) await emitTool({ ...firstBrowse });
                })().catch(() => undefined);
                await recordingStart;
              }
            );
          }, deadlineAtMs);
        } catch (error) {
          if (error instanceof RunDeadlineExceeded) {
            // A VM task or deploy outlasted the request budget between the
            // round-level checks: stop waiting, record the interruption, and
            // close the run so the reply persists inside the remaining
            // maxDuration margin. The interrupted step is reported as
            // unfinished, not counted among the completed summaries.
            await emitTool({
              id: call.id,
              name: call.name,
              state: "failed",
              args: { arguments: call.arguments.slice(0, 500) },
              summary: `${call.name} was still running when the request budget ran out and was interrupted mid-flight.`,
            });
            reply = await composeDeadlineClose(call.name, true);
            streamedReplyChars = 0;
            closedByDeadline = true;
            break;
          }
          console.error("[Workspace tool] failed", call.name, error);
          // Say what actually failed - the real error with its cause chain,
          // not a canned line - capped at 500 chars like inference errors so
          // a runaway error body cannot flood the context.
          const failureDetail = errorChainText(error) || String(error);
          execution = {
            ok: false,
            result: `The tool call failed unexpectedly: ${
              failureDetail.length > 500
                ? `${failureDetail.slice(0, 500)}…`
                : failureDetail
            }`,
          };
        }
        // Remember the web sources this call consulted so the reply can list
        // them at the bottom - the research report's own source list and the
        // page a browse call opened both count, failed calls do not.
        citations.record(call.name, call.arguments, execution);
        if (execution.ok && isPlanTool(call.name)) {
          planWrittenThisRun = true;
          planWriteFailure = undefined;
        }
        if (execution.action) actions.push(execution.action);
        lastRoundSummaries.push(toolSummary(call, execution));
        if (execution.ok) {
          // A retry that succeeded resolves its earlier identical failure.
          failedSteps.delete(resolveKey);
        } else {
          const failureText =
            execution.result.length > 240
              ? `${execution.result.slice(0, 240)}…`
              : execution.result;
          failedSteps.set(resolveKey, `${call.name} - ${failureText}`);
          if (isPlanTool(call.name))
            planWriteFailure = `${call.name} - ${failureText}`;
          const attempt = failedAttempts.get(attemptKey);
          if (attempt) attempt.count += 1;
          else
            failedAttempts.set(attemptKey, {
              count: 1,
              firstFailure: failureText,
            });
        }
        await emitTool({
          id: call.id,
          name: call.name,
          state: execution.ok ? "completed" : "failed",
          args: { arguments: call.arguments.slice(0, 500) },
          summary: toolSummary(call, execution),
          ...(execution.detail
            ? { detail: execution.detail.slice(0, 16000) }
            : {}),
          ...(execution.diff ? { diff: execution.diff } : {}),
          // The generated picture rides along on the settled row only: the
          // running state has no image yet, and repeating megabytes of base64
          // on every progress update would flood both stream and ledger.
          ...(execution.generatedImage
            ? { image: execution.generatedImage }
            : {}),
          ...(execution.connectorsRequest
            ? { connectorsRequest: execution.connectorsRequest }
            : {}),
          ...(execution.preview ? { preview: execution.preview } : {}),
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: execution.result,
        });
        if (execution.screenshot) screenshotsThisRound.push(execution.screenshot);
        // Coder-delegation guard: remember specialist use, and flag a round
        // where the agent wrote substantial code itself without it. The
        // nudge is queued and delivered once, after the round's tool
        // results, so it never breaks the tool-call message chain.
        if (execution.specialistDown) {
          specialistDown = true;
          ownCodingGate.specialistDownThisRun = true;
          ownCodingGate.blocked = true;
          ownCodingGate.awaitingAcceptance = false;
        }
        if (call.name === "editor") {
          codeTaskUsed = true;
          coderNudgePending = false;
          // A working specialist clears any lingering acceptance question:
          // self-coding rules return to the normal mandatory-delegation mode.
          if (
            execution.ok &&
            (ownCodingGate.awaitingAcceptance || priorAcceptance !== "none")
          ) {
            ownCodingGate.awaitingAcceptance = false;
            ownCodingGate.blocked = false;
            ownCodingGate.specialistDownThisRun = false;
            specialistDown = false;
            await recordSpecialistAcceptance(ownerId, chatId, "cleared");
          }
        }
        if (call.name === "accept_own_coding" && execution.ok) {
          codeTaskUsed = true;
        } else if (
          execution.ok &&
          !codeTaskUsed &&
          !coderNudgeSent &&
          !coderNudgePending &&
          (call.name === "create_file" || call.name === "edit_file") &&
          typeof execution.action?.name === "string"
        ) {
          let written = "";
          try {
            const parsed = JSON.parse(call.arguments || "{}") as {
              content?: unknown;
            };
            if (typeof parsed?.content === "string") written = parsed.content;
          } catch {
            // Malformed arguments: no nudge, the tool already reported it.
          }
          if (
            isCodeFileName(execution.action.name) &&
            isSubstantialCode(written)
          ) {
            coderNudgePending = true;
            coderNudgeFile = execution.action.name;
          }
        }
        // The editor specialist paused at its slice deadline with work
        // remaining (its checkpoint is durable and the next slice resumes
        // automatically). Close this segment out-of-budget like a deadline
        // interrupt - the continuation defers to the open editor row - and
        // never let a later call in this round start side effects on a
        // workspace the specialist is about to keep editing.
        if (execution.editorIncomplete) {
          reply = await composeDeadlineClose(call.name, true);
          streamedReplyChars = 0;
          closedByDeadline = true;
          break;
        }
      }
      // end_turn breaks the call loop above, so a follow_up call the model
      // wrote after it in the same round never reached its branch. Re-walk
      // the round's calls so the order the model wrote them in cannot decide
      // whether the suggestions appear (handled calls are skipped inside).
      if (endTurnCalled)
        for (const call of calls) await recordFollowUps(call);
      // Coder-delegation guard: deliver the queued nudge once, only when the
      // run is continuing anyway - never on the closing or end_turn exits.
      // With the specialist confirmed down, self-coding is disclosed
      // degraded mode - nudging back toward the editor would be noise.
      if (
        coderNudgePending &&
        !closedByDeadline &&
        !endTurnCalled &&
        !specialistDown
      ) {
        coderNudgePending = false;
        coderNudgeSent = true;
        messages.push({ role: "user", content: coderNudgeFor(coderNudgeFile) });
      }
      // Failure disclosure: one nudge per run, queued the first time a
      // round's tool calls fail and delivered after the round's results
      // (never on the closing or end_turn exits, where the reply is already
      // final and the error-path note below carries the failures instead).
      if (
        failedSteps.size > 0 &&
        !failureNudgeSent &&
        !closedByDeadline &&
        !endTurnCalled
      ) {
        failureNudgeSent = true;
        messages.push({
          role: "user",
          content: failureNudgeFor(Array.from(failedSteps.values())),
        });
      }
      // The browse tool's desktop screenshot. A GUI agent steers by looking,
      // so the freshest capture of the round rides back as vision input - and
      // only the freshest one, since it is the current state of the screen and
      // a round that browsed repeatedly would otherwise pay for every
      // intermediate frame. Never on the closing or end_turn exits, where no
      // further round will read it.
      if (
        screenshotsThisRound.length > 0 &&
        visionSupported &&
        !closedByDeadline &&
        !endTurnCalled
      ) {
        const latest = screenshotsThisRound[screenshotsThisRound.length - 1];
        messages.push({
          role: "user",
          content: [
            {
              type: "text" as const,
              text: "Screenshot of the browser desktop, taken right after your last browse command: this is the screen as it is now. Read the positions you need off it for your next click, scroll or keypress, and tell the user in words what the page shows - they cannot see this image.",
            },
            { type: "image_url" as const, image_url: { url: latest.dataUri } },
          ],
        });
        visionActive = true;
      }
      // The deadline hit mid-tool: the closing reply is already set - leave
      // the round loop without refreshing state or starting a new round.
      if (closedByDeadline) break;
      // The model explicitly ended its turn: the reply is final - persist it
      // without refreshing state or starting another round.
      if (endTurnCalled) break;
      // Refresh workspace state so later rounds resolve names/ids created
      // or removed by this round's tools.
      computer = await getWorkspaceComputer(ownerId);
      messages[0] = systemMessage();
    }

    if (specialistDown) {
      // The run ends with the acceptance question the model asked: mark the
      // chat pending so the NEXT user turn can accept (and only that turn,
      // via accept_own_coding, unlocks Nova's own coding).
      await recordSpecialistAcceptance(ownerId, chatId, "pending");
    }
    // A plan revision that was attempted but never saved leaves the stored
    // plan at an earlier revision than the one the reply describes - and when
    // the failure and end_turn land in the same round, no failure nudge ever
    // reaches the model, so the final reply carries no disclosure either. Say
    // it here, under the reply, and keep the approval controls withheld (the
    // gate below records nothing) until a revision is actually saved. Only
    // plan-write calls count: an unrelated failed step (a rate-limited
    // search, a timed-out thinker) discloses nothing about the plan.
    const failedPlanSave = planWriteFailure
      ? `\n\nNote: ${planWriteFailure}. The plan on file does not include that change - ask me to save it again and the revised plan will be ready to approve.`
      : "";
    if (failedPlanSave) reply += failedPlanSave;
    // Where this run's web sources go depends on who renders the reply. The
    // web chat draws them itself - a collapsible list under the reply, read
    // back from the internal row written below - so its text stays the model's
    // own words and the list survives a reload. Telegram and email have no
    // such surface: they get the block appended to the text, listing every
    // source the reply does not already link.
    const inlineCitations =
      options.channel !== "web" || Boolean(options.emailReply);
    // Appended here - after the run has settled - so every way a run can end
    // (end_turn, a deadline close) delivers the same list, and a reply with
    // nothing cited stays exactly as the model wrote it.
    const citationBlock =
      reply.trim() && inlineCitations
        ? citations.block(reply, citationStyleFor(options.channel))
        : "";
    if (citationBlock) reply += citationBlock;
    // A run that closes with no visible reply text no longer gets the canned
    // "I could not complete that request" notice. It repeated on every
    // textless close even though a failed step already gets its own retry
    // nudge inside the model's context (failureNudgeFor above), so the line
    // was noise rather than information. Nothing is streamed and nothing is
    // persisted now - the tool rows that ran still show what happened - and
    // every caller already treats a missing reply as "no text": the web
    // client polls the ledger, Telegram sends nothing either (its own canned
    // empty-reply note is gone too), an automation run reports no report,
    // and auto-title skips the chat.
    const hasReply = Boolean(reply.trim());
    // The reply already streamed to the client token-by-token: re-sending the
    // full text would duplicate what the user watched appear. Only the
    // citation block is new in that case, so that is all that gets sent.
    if (hasReply && streamedReplyChars === 0) await options.onChunk?.(reply);
    else if (hasReply && streamedReplyChars > 0) {
      if (citationBlock) await options.onChunk?.(citationBlock);
      if (failedPlanSave) await options.onChunk?.(failedPlanSave);
    }
    const message = hasReply ? await persistAssistant(reply) : undefined;
    // The web chat's collapsible: one internal row written directly beneath
    // the reply holds every source this turn gathered, naming the reply's
    // ledger id so the client attaches it to that reply even if another
    // message lands between the two writes. Skipped when the reply itself is
    // not there - a textless close cites nothing. A persistence failure must
    // not break the run: the reply is already saved and the list is an extra.
    if (message && !inlineCitations) {
      const cited = normalizeCitations(citations.list());
      if (cited.length > 0) {
        try {
          await appendChatMessageForUser(ownerId, {
            chatId,
            role: "assistant",
            content: buildCitationsMessage(message.id, cited),
          });
        } catch (error) {
          console.error("[Chat] failed to persist citations", error);
        }
      }
    }
    // A settled planning turn offers its plan for approval whenever the plan
    // document is there to approve - written this run, or already sitting at
    // the revision an earlier turn marked ready. A step that failed along the
    // way (a web search that rate-limited, a thinker call that timed out) says
    // nothing about the plan itself, so it must not withhold the controls: the
    // reader was shown a complete plan and was left with no way to approve it.
    // The exception is an unsaved plan revision: the stored file is then an
    // earlier revision than the one the reply describes, so the ready state is
    // withheld (the turn stays pending, and the reply above discloses the
    // failed save) until a revision is actually written. A failed save does
    // not lock the stored plan out for good - a later turn that simply
    // discusses it (no plan write attempted, the file still matching the last
    // ready revision, and no approval recorded after it) re-offers it for
    // approval, with the approval bound to the stored hash.
    // `planWriteFailure` is cleared by any later plan write that landed, and
    // unrelated tool failures never set it.
    if (
      !options.emailReply &&
      !options.agentChat &&
      !goalRun &&
      agentMode === "plan" &&
      activePlanId &&
      endTurnCalled &&
      hasReply &&
      !closedByDeadline
    ) {
      const settledComputer = await getWorkspaceComputer(ownerId);
      const planFile = settledComputer.files.find(
        file =>
          (file.folderId ?? null) === null &&
          file.name.toLowerCase() === planFileName(chatId).toLowerCase()
      );
      if (planFile) {
        const planContent = String(planFile.content ?? "");
        const revision = planRevisionHash(planContent);
        const unchangedReadyPlan =
          previousReadyState?.revision === revision;
        if (
          planContent.trim() &&
          planWriteFailure === undefined &&
          (planWrittenThisRun || unchangedReadyPlan)
        ) {
          await recordPlanApprovalState(ownerId, chatId, {
            status: "ready",
            // Restoring from the ledger (a no-change turn after a failed
            // save) keeps the stored plan's id; a write this run keeps the
            // active one.
            planId:
              !planWrittenThisRun && unchangedReadyPlan && previousReadyState
                ? previousReadyState.planId
                : activePlanId,
            revision,
          });
        }
      }
    }
    // The turn's follow-up suggestions ride directly beneath the reply they
    // belong to as an internal ledger row the web client renders as tappable
    // chips. A deadline close is not a settled turn - the continuation runs
    // next - so its suggestions are dropped with the closing status. A
    // persistence failure must not break the run: the reply is already saved.
    if (hasReply && !closedByDeadline && suggestedFollowUps.length > 0) {
      try {
        await appendChatMessageForUser(ownerId, {
          chatId,
          role: "assistant",
          content: buildFollowUpMessage(suggestedFollowUps),
        });
      } catch (error) {
        console.error("[Chat] failed to persist follow-up suggestions", error);
      }
    }
    // Preparing the next turn: after a settled run that actually changed the
    // workspace (created/edited/renamed/moved/deleted files or folders), a
    // background subagent spins up with the /init prompt and keeps AGENTS.md
    // current so future sessions inherit the project's house rules. The user
    // sees only one `preparing_next_turn` activity run and settle. Awaited
    // before returning (see launchPreparingNextTurn) so the sandbox is kept
    // warm until the subagent has written.
    if (
      !closedByDeadline &&
      options.channel === "web" &&
      actions.some(
        (action: AgentAction) =>
          (action.kind === "file" || action.kind === "folder") &&
          action.name &&
          action.name !== "AGENTS.md"
      )
    ) {
      await launchPreparingNextTurn({
        ownerId,
        chatId,
        // A file/folder action ran, so the sandbox was woken by that tool -
        // read the same promise rather than starting a fresh wake.
        sandbox: await sandboxWake,
        workspaceId: sandboxWorkspaceId,
        deadlineAtMs,
        // The run's persisting emitter: the preparing_next_turn rows are
        // streamed AND appended to the chat ledger like every other tool
        // activity, so a page reload still shows them and a client that
        // loses the stream sees the settled state on its next poll.
        emitTool,
        onEvent: options.onEvent,
      });
    }
    return { message, actions, outOfBudget: closedByDeadline };
  } catch (error) {
    console.error("[Chat] AI gateway chat failed", error);
    // Record built-in Nova-model failures for the admin notification tab.
    // Only failures from the model call itself are logged: setup, database
    // and sandbox errors are not Nova-model failures. BYOK failures stay
    // with the workspace's own provider and are never logged, matching the
    // inference API and peak-queue paths.
    if (!byok && modelCallFailed) {
      void recordNovaApiError({ ownerId, error, isNovaModel: true }).catch(() => {});
    }
    const kind =
      error instanceof AiGatewayClientError ? error.kind : "unavailable";
    const failureNote =
      "\n\nNova lost the connection to its AI service before this reply finished. Everything so far is saved - send another message and I will continue from here.";
    // A run that dies mid-flight on an inference error must still disclose
    // the tool steps that failed before it died: without this, the error
    // reply read as "everything so far is saved" while the steps behind
    // "so far" had failed invisibly (e.g. the project scaffold that never
    // landed, followed by reads of files that could never exist).
    const unresolvedFailures = Array.from(failedSteps.values());
    const failedStepsNote = unresolvedFailures.length
      ? `\n\nSteps that failed during this run (not completed):\n${unresolvedFailures
          .slice(-5)
          .map((step, index) => `${index + 1}. ${step}`)
          .join("\n")}`
      : "";
    // Every failure keeps an actionable, user-facing lead (each kind below
    // says what happened and what to do). On top of the lead, an
    // AiGatewayClientError IS the model's own error message - nova-pro's
    // provider error, the user's key, their quota, their model id - so it is
    // disclosed in full via modelFailureDetail below: the generic copy would
    // hide the one clue that explains the failure, and the same text is what
    // Telegram delivers (it renders this reply). Deployment-internal kinds
    // (a missing or rejected credential) and errors that did not come from
    // the model path (internal failures such as drizzle query wrappers) keep
    // the sanitized notice alone: they can expose Nova internals such as
    // database causes, config names and endpoints, which stay in the server
    // log the catch above already wrote.
    let reply: string;
    if (byok && error instanceof AiGatewayClientError) {
      const detail = redactModelCredentials(error.message.trim());
      reply = detail
        ? `Your provider returned an error: ${detail}`
        : AI_UNAVAILABLE_PREFIX + "Your provider could not be reached. Please try again shortly.";
    } else if (kind === "configuration") {
      reply =
        "Nova's AI is not connected on this workspace yet. An administrator must finish setting it up before chat is available.";
    } else if (kind === "allowance_reached") {
      reply =
        "Nova's shared request allowance has been reached. New requests are blocked until an administrator raises the cap.";
    } else if (kind === "usage_exhausted") {
      reply =
        "You've reached today's usage limit. It resets at midnight UTC; everything so far is saved.";
    } else if (kind === "rate_limit") {
      reply =
        "Too many requests right now. Everything so far is saved - please try again in a little while.";
    } else if (kind === "client_error") {
      reply =
        "Nova's AI service rejected this request (for example an unsupported model or an oversized prompt). Retrying cannot fix that, so I stopped. Please adjust the request and try again; everything so far is saved.";
    } else {
      // A long tool-calling run often streams part of the reply to the client
      // (the Telegram placeholder, the web stream) before the gateway fails
      // mid-run. Keep what the user already watched instead of throwing it
      // away and replacing it with an error notice.
      const partial = streamedRunText.trim();
      if (partial) {
        reply = partial + failureNote;
      } else if (kind === "invalid_response") {
        reply =
          "Nova's AI service returned an invalid response. Please try again shortly.";
      } else {
        // Only a failure that never came from the model call lands here
        // without an error to disclose (a database cause, a sandbox
        // internal): it stays in the server log above and the chat gets a
        // fixed generic notice. An AiGatewayClientError still has its own
        // message appended below, after this lead.
        reply =
          AI_UNAVAILABLE_PREFIX +
          "Nova hit an unexpected error and could not finish this reply. Everything so far is saved - please try again shortly.";
      }
    }
    // Disclose the model's own error text next to the lead, in the reply the
    // user actually sees (web stream, chat ledger, Telegram). The BYOK branch
    // above already quoted its provider's error verbatim, so only the
    // built-in nova-pro path adds the detail here.
    const detailNote = byok
      ? ""
      : modelFailureDetail(error, reply, "nova-pro");
    if (detailNote) reply += detailNote;
    // Only emit what the client has not already seen streamed live.
    await options.onChunk?.(
      streamedRunText.trim()
        ? failureNote + detailNote
        : reply + failedStepsNote
    );
    const message = await persistAssistant(reply + failedStepsNote);
    return { message, actions, outOfBudget: false };
  } finally {
    // Never wait for startup here: its continuation stops a late recorder.
    await closeRecordingActivity();
    if (recording) {
      await raceToolDeadline(() => stopDesktopRecording(recording!), Date.now() + 2000).catch(() => undefined);
    }
    // End of run, on every exit path (completed, stopped, deadline, error):
    // sync the live sandbox filesystem - files created or changed by bash,
    // VM tasks, or mirrored tool ops - back into the durable Neon/S3 store,
    // then pause the persistent machine so it is not billed while idle.
    //
    // Only a run that already woke the sandbox has anything to settle: a
    // text-only reply never started a wake, and calling wakeSandbox() here
    // would boot a machine purely to pause it. A wake still in flight (the
    // tool that needed it finished first) is awaited through the same
    // promise, so it lands synced-and-paused rather than left running.
    const sandbox = wakeStarted ? await sandboxWake : undefined;
    if (sandbox && sandboxWorkspaceId !== undefined) {
      await syncAgentSandbox(ownerId, sandboxWorkspaceId, sandbox);
      // A run chaining straight into its next segment resumes within seconds:
      // pausing it would add a cold resume to every continuation, so it is
      // left warm. Every other exit path pauses. The next run reconnects and
      // E2B auto-resumes the paused machine.
      if (!options.continuationPlanned)
        await pauseAgentSandbox(ownerId, sandboxWorkspaceId, sandbox);
    }
  }
}
