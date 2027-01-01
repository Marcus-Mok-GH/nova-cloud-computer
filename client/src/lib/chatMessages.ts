import { isBrowserRecordingId } from "@shared/browserRecording";
// The internal-row markers are a byte-for-byte contract with the server's
// writers; both sides import the single definition in `@shared/const`.
import {
  CONTINUATION_PROMPT,
  TOOL_ACTIVITY_MESSAGE_PREFIX,
  SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX,
  AGENT_MODE_MESSAGE_PREFIX,
  FOLLOW_UP_MESSAGE_PREFIX,
  GOAL_MESSAGE_PREFIX,
  CITATIONS_MESSAGE_PREFIX,
  INTERNAL_MESSAGE_PREFIXES,
} from "@shared/const";
import { normalizeFollowUps } from "@shared/followUps";
import { latestAgentModeMarker } from "@shared/agentMode";
import {
  parseCitationsMessage,
  type MessageCitation,
} from "@shared/citations";

export {
  CONTINUATION_PROMPT,
  TOOL_ACTIVITY_MESSAGE_PREFIX,
  SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX,
  AGENT_MODE_MESSAGE_PREFIX,
  FOLLOW_UP_MESSAGE_PREFIX,
  GOAL_MESSAGE_PREFIX,
  CITATIONS_MESSAGE_PREFIX,
};

export type { MessageCitation };

/**
 * True for internal rows the UI must never show as chat bubbles. Role-aware:
 * the server writes these rows as assistant rows, so a *user* message that
 * merely opens with a marker is still the user's own text - it stays visible
 * and keeps its place in the conversation instead of being silently treated
 * as bookkeeping the server recorded.
 */
export const isInternalChatMessage = (
  content: string,
  role?: ChatRole
): boolean =>
  role !== "user" &&
  INTERNAL_MESSAGE_PREFIXES.some(prefix => content.startsWith(prefix));

/**
 * True for the automatic-continuation user turn the server persists when a
 * previous segment ran out of time. The user never typed it, so the chat
 * renders it as a resume divider - never as their bubble with copy/speak
 * actions, which read as if Nova was quoting its own instructions back.
 */
export const isContinuationPrompt = (content: string): boolean =>
  content.trim() === CONTINUATION_PROMPT;

type ChatRole = "user" | "assistant";
export type PersistedChatMessage = {
  id: number;
  role: ChatRole;
  content: string;
  /**
   * When the row was written. The server ledger already carries it
   * (`chatMessages.createdAt`), so the thread can show a clock per message
   * with no schema change; older clients and test fixtures omit it.
   */
  createdAt?: string | Date | null;
};

/** A submitted message waiting for its persisted ledger row, owned by one chat. */
export type PendingUserMessage = { chatId: string; content: string };

/** Shows an optimistic user message only in the conversation it was sent to. */
export function pendingUserContentForChat(
  pending: PendingUserMessage | null,
  chatId: string | undefined
): string {
  return pending && pending.chatId === chatId ? pending.content : "";
}

/** Coerces a ledger timestamp (tRPC sends ISO strings) to a Date, or null. */
export function toMessageDate(value: unknown): Date | null {
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    return isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/**
 * Short clock for a message header: "2:45 PM" today, "Mon 2:45 PM" within
 * the last week, "Mar 4, 2:45 PM" older. Null when the row has no usable
 * timestamp, so callers show no clock at all rather than a wrong one.
 */
export function formatMessageTime(
  value: unknown,
  now: Date = new Date()
): string | null {
  const date = toMessageDate(value);
  if (!date) return null;
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return formatClock(date);
  const dayMs = 24 * 60 * 60 * 1000;
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const ageMs = startOfToday.getTime() - date.getTime();
  if (ageMs >= 0 && ageMs < 7 * dayMs) {
    const weekday = date.toLocaleDateString(undefined, { weekday: "short" });
    return `${weekday} ${formatClock(date)}`;
  }
  const label = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
  return `${label}, ${formatClock(date)}`;
}

const formatClock = (date: Date): string =>
  date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });

export type ChatWorkflowMode = "chat" | "plan" | "build";

/**
 * The workflow stage a conversation is in, derived from its persisted rows the
 * same way the server resolves it: the latest mode marker wins, a chat with no
 * marker and no assistant turn is new (chat mode), and any older conversation
 * without a marker is treated as build. Used to label the header badge.
 */
export function chatWorkflowMode(
  messages: PersistedChatMessage[]
): ChatWorkflowMode {
  const marker = latestAgentModeMarker(messages);
  if (marker) return marker;
  return messages.some(message => message.role === "assistant")
    ? "build"
    : "chat";
}

/**
 * Parses an internal follow-up row back into its suggestions; null when the
 * row is not a usable one. Shares the server's normalization core
 * (`@shared/followUps`); unlike the writer it only accepts the array form
 * the server persists, so a hand-edited bare string cannot render chips.
 */
export function parseFollowUpMessage(content: string): string[] | null {
  if (!content.startsWith(FOLLOW_UP_MESSAGE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      content.slice(FOLLOW_UP_MESSAGE_PREFIX.length)
    ) as unknown;
    if (!Array.isArray(parsed)) return null;
    const followUps = normalizeFollowUps(parsed);
    return followUps.length ? followUps : null;
  } catch {
    return null;
  }
}

/**
 * The follow-up suggestions to show under the newest reply, or [] when there
 * are none. A marker row belongs to the reply written just above it, so the
 * walk starts at the end of the ledger: it skips the internal rows that can
 * land after the marker (the preparing-next-turn activity run), stops at the
 * first real message - the newest reply, or the user's next message - and
 * treats anything older as a previous turn. That is what makes chips go stale
 * the moment the reader replies, and keeps a reply that never offered
 * suggestions from borrowing the previous turn's.
 */
export function latestFollowUpSuggestions(
  messages: PersistedChatMessage[]
): string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // The user's next message invalidates the previous turn's chips no matter
    // what it says, even text that looks like an internal marker row.
    if (message.role === "user" || !isInternalChatMessage(message.content))
      return [];
    const followUps = parseFollowUpMessage(message.content);
    if (followUps) return followUps;
  }
  return [];
}

/**
 * The web sources each reply gathered, keyed by that reply's ledger id. Each
 * citations row names the reply it belongs to, so attachment follows that id
 * wherever the row landed - a user message written between the reply and its
 * row cannot steal the list or make it vanish. Only assistant rows are read
 * as citation records: user text that happens to open with the marker stays
 * the user's message and never fabricates sources for an earlier reply.
 * Every reply keeps its own list, so an older answer does not borrow the
 * newest turn's sources.
 */
export function citationsByReplyId(
  messages: PersistedChatMessage[]
): Map<number, MessageCitation[]> {
  const byReply = new Map<number, MessageCitation[]>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const record = parseCitationsMessage(message.content);
    if (record) byReply.set(record.replyId, record.citations);
  }
  return byReply;
}

/** Who made a tool call: Nova itself, or the sub-agent it delegated to. */
export type ToolActivityOwner =
  | "nova"
  | "coding-specialist"
  | "research-agent"
  | "thinker-agent"
  | "vm-agent";

export type ToolActivity = {
  id: string;
  name: string;
  state: "running" | "completed" | "failed";
  args: Record<string, string>;
  summary?: string;
  /**
   * Who made the call, when the producer knows it was not Nova itself.
   * Only the Editor specialist's own steps are stamped server-side
   * (`coding-specialist`); all other rows carry none and the actor is
   * derived from the tool name (see toolActivityActor).
   */
  owner?: ToolActivityOwner;
  /** When this row was written; read from the ledger row's createdAt. */
  createdAt?: string | Date | null;
  /** Live progress note while running, or the full tool response once done. */
  detail?: string;
  /**
   * Unified diff of what an edit_file call changed (before -> after), so the
   * edit's dropdown can show the actual change. Absent for tools that do not
   * rewrite a whole file.
   */
  diff?: string;
  /**
   * A generated image's data URI (generate_image only), persisted with the row
   * so the picture stays visible after a reload. Absent for other tools.
   */
  image?: string;
  browserRecordingId?: string;
  /** Validated account access request from request_connector_connection. */
  connectorsRequest?: {
    toolkits: Array<"github" | "gmail" | "vercel">;
    reason?: string;
  };
  /** Bounded, validated preview_file payload. */
  preview?: { fileId?: number; name: string; path: string; mimeType: string; content: string; truncated: boolean };
  /**
   * Live-only accumulation of every progress note a running tool streamed,
   * oldest first, so long-running sub-agents (research_web, editor) can
   * show their process as an append-only log. Never persisted: completed
   * activities drop it, and the server never stores it.
   */
  progressLog?: string[];
};

/**
 * Merges an incoming tool activity event into the current one: ordinary
 * fields overwrite, but a fresh progress note on a running tool is appended
 * to progressLog so the dropdown streams the process line by line instead
 * of replacing a single detail line. Final states (completed/failed) drop
 * the log - the finished panel shows the result, not the history.
 */
export function mergeToolActivity(
  current: ToolActivity,
  incoming: ToolActivity
): ToolActivity {
  const merged: ToolActivity = { ...current, ...incoming };
  // Thinking blocks carry the full accumulated reasoning in `detail` on
  // every update, so they overwrite it wholesale instead of appending to
  // the progress log like incremental tool progress notes do.
  // The thinker sub-agent streams the same way while it runs: each update
  // carries everything it has produced so far, so the panel can watch it
  // think in real time instead of logging hundreds of tiny deltas.
  if (
    incoming.name === "thinking" ||
    (incoming.name === "thinker" && incoming.state === "running")
  ) {
    merged.progressLog = undefined;
    return merged;
  }
  if (
    incoming.state === "running" &&
    incoming.detail &&
    incoming.detail !== current.detail
  ) {
    merged.progressLog = [...(current.progressLog ?? []), incoming.detail];
  } else if (incoming.state !== "running") {
    merged.progressLog = undefined;
  }
  return merged;
}

/**
 * One chronological entry in the live (un-persisted) transcript: either a
 * segment of streamed assistant text or a tool activity. Text that arrives
 * between tool calls starts a new segment, so the live view stacks events in
 * the order they actually happened - text first, then the tools it announced,
 * then more text - instead of lumping all text into one bubble after the tools.
 */
export type LiveChatEvent =
  | { kind: "text"; content: string }
  | { kind: "tool"; activity: ToolActivity };

/**
 * Appends a streamed text delta to the live transcript. Consecutive deltas
 * extend the trailing text segment; a delta that arrives after a tool event
 * starts a NEW segment, because a tool call separates the two text bursts.
 */
export function appendLiveTextDelta(
  events: LiveChatEvent[],
  delta: string
): LiveChatEvent[] {
  if (!delta) return events;
  const last = events[events.length - 1];
  if (last && last.kind === "text") {
    // One copy instead of slice-then-spread: this runs for every streamed
    // delta, so the transcript is copied once per token, not twice.
    const next = events.slice();
    next[next.length - 1] = { kind: "text", content: last.content + delta };
    return next;
  }
  return [...events, { kind: "text", content: delta }];
}

/**
 * Adds or updates a tool event in the live transcript. A state update for a
 * tool already in the list merges in place, keeping the tool at its original
 * chronological position; a first sighting appends after whatever text
 * preceded it. This is what keeps tool lines stacked below the intro text
 * that announced them.
 */
export function upsertLiveToolEvent(
  events: LiveChatEvent[],
  incoming: ToolActivity
): LiveChatEvent[] {
  const index = events.findIndex(
    event => event.kind === "tool" && event.activity.id === incoming.id
  );
  if (index === -1) {
    return [
      ...events,
      {
        kind: "tool",
        activity: mergeToolActivity(
          {
            id: incoming.id,
            name: incoming.name,
            state: "running",
            args: incoming.args ?? {},
          },
          incoming
        ),
      },
    ];
  }
  const current = events[index];
  if (current.kind !== "tool") return events;
  const next = events.slice();
  next[index] = {
    kind: "tool",
    activity: mergeToolActivity(current.activity, incoming),
  };
  return next;
}

/** One renderable entry of the live (un-persisted) transcript. */
type LiveChatItem =
  | { kind: "text"; content: string }
  | { kind: "toolRun"; activities: ToolActivity[] };

/**
 * Shared run/flush fold behind both groupers: consecutive tool activities
 * collapse into one `toolRun` item; everything else passes through in order.
 */
function groupActivityRuns<TInput, TItem>(
  inputs: TInput[],
  toActivity: (input: TInput) => ToolActivity | null,
  toItem: (input: TInput) => TItem
): Array<TItem | { kind: "toolRun"; activities: ToolActivity[] }> {
  const items: Array<TItem | { kind: "toolRun"; activities: ToolActivity[] }> =
    [];
  let run: ToolActivity[] = [];
  const flushRun = () => {
    if (run.length > 0) {
      items.push({ kind: "toolRun", activities: run });
      run = [];
    }
  };
  for (const input of inputs) {
    const activity = toActivity(input);
    if (activity) {
      run.push(activity);
      continue;
    }
    flushRun();
    items.push(toItem(input));
  }
  flushRun();
  return items;
}

/**
 * Folds the ordered live events into render items: each streamed text segment
 * stays exactly where it happened, and each consecutive stretch of tool events
 * collapses into one run so the live view keeps a single compact card per
 * stretch. This is what keeps a live turn in arrival order - an intro line
 * ("let me check that") stays above the tools it announced instead of being
 * left behind below them once those tools arrive.
 */
export function groupLiveChatItems(events: LiveChatEvent[]): LiveChatItem[] {
  return groupActivityRuns(
    events,
    event => (event.kind === "tool" ? event.activity : null),
    event => ({
      kind: "text" as const,
      content: event.kind === "text" ? event.content : "",
    })
  );
}

/**
 * The id of the first tool that follows the text segment at `index` in the
 * live transcript, or null when no tool follows it. A live line of narration
 * is anchored above that tool so the turn keeps the order the user watched:
 * what Nova said, then the tools it announced.
 */
function nextToolActivityId(
  items: LiveChatItem[],
  index: number
): string | null {
  for (let next = index + 1; next < items.length; next += 1) {
    const item = items[next];
    if (item.kind === "toolRun" && item.activities[0])
      return item.activities[0].id;
  }
  return null;
}

/**
 * Largest embedded tool image the reader will render, in data-URI characters.
 * Matches the server's per-image byte cap (4 MB of bytes, ~5.4 MB of base64)
 * with headroom; a longer value is treated as absent rather than rendered.
 */
const MAX_EMBEDDED_TOOL_IMAGE_CHARS = 5_500_000;

function parseFilePreview(value: unknown): ToolActivity["preview"] {
  if (!value || typeof value !== "object") return undefined;
  const preview = value as Record<string, unknown>;
  const isImage = typeof preview.mimeType === "string" && preview.mimeType.startsWith("image/");
  const maximum = isImage ? MAX_EMBEDDED_TOOL_IMAGE_CHARS : 40_000;
  if (
    (preview.fileId !== undefined && (typeof preview.fileId !== "number" || !Number.isSafeInteger(preview.fileId) || preview.fileId <= 0)) ||
    typeof preview.name !== "string" || preview.name.length > 240 ||
    typeof preview.path !== "string" || preview.path.length > 8_192 ||
    typeof preview.mimeType !== "string" || preview.mimeType.length > 120 ||
    typeof preview.content !== "string" || preview.content.length > maximum ||
    typeof preview.truncated !== "boolean"
  ) return undefined;
  if (!preview.content && preview.fileId === undefined) return undefined;
  // Sync-marked binaries carry an optional `;nova-binary` segment before
  // `;base64` (see server workspaceSync); accept both stored forms.
  if (isImage && preview.content && !/^data:image\/(?:png|jpeg|gif|webp)(?:;nova-binary)?;base64,/i.test(preview.content)) return undefined;
  return {
    fileId: preview.fileId,
    name: preview.name,
    path: preview.path,
    mimeType: preview.mimeType,
    content: preview.content,
    truncated: preview.truncated,
  };
}

function parseConnectorRequest(value: unknown): ToolActivity["connectorsRequest"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { toolkits, reason } = value as Record<string, unknown>;
  if (!Array.isArray(toolkits) || !toolkits.length) return undefined;
  const unique: NonNullable<ToolActivity["connectorsRequest"]>["toolkits"] = [];
  for (const toolkit of toolkits) {
    if (toolkit !== "github" && toolkit !== "gmail" && toolkit !== "vercel")
      return undefined;
    if (!unique.includes(toolkit)) unique.push(toolkit);
  }
  if (reason === undefined) return { toolkits: unique };
  if (typeof reason !== "string") return undefined;
  const trimmed = reason.trim();
  if (!trimmed || trimmed.length > 240) return undefined;
  return { toolkits: unique, reason: trimmed };
}

export function parsePersistedToolActivity(
  content: string,
  createdAt?: string | Date | null
): ToolActivity | null {
  if (!content.startsWith(TOOL_ACTIVITY_MESSAGE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      content.slice(TOOL_ACTIVITY_MESSAGE_PREFIX.length)
    );
    if (
      !parsed ||
      typeof parsed.id !== "string" ||
      typeof parsed.name !== "string"
    )
      return null;
    if (
      parsed.state !== "running" &&
      parsed.state !== "completed" &&
      parsed.state !== "failed"
    )
      return null;
    return {
      id: parsed.id,
      name: parsed.name,
      state: parsed.state,
      args: parseStringRecord(parsed.args),
      owner: isToolActivityOwner(parsed.owner) ? parsed.owner : undefined,
      createdAt: createdAt ?? undefined,
      summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
      detail: typeof parsed.detail === "string" ? parsed.detail : undefined,
      // Guard the embedded picture: it must be an image data URI of bounded
      // size, so a corrupt or hostile ledger row cannot smuggle markup into
      // the chat's <img src>.
      image: typeof parsed.image === "string" &&
        parsed.image.startsWith("data:image/") &&
        parsed.image.length <= MAX_EMBEDDED_TOOL_IMAGE_CHARS
        ? parsed.image
        : undefined,
      browserRecordingId: isBrowserRecordingId(parsed.browserRecordingId) ? parsed.browserRecordingId : undefined,
      preview: parseFilePreview(parsed.preview),
      connectorsRequest: parseConnectorRequest(parsed.connectorsRequest),
    };
  } catch {
    return null;
  }
}

/**
 * Whether a persisted row's `owner` field names a known actor. Anything else
 * (a row written before the field existed, or an unrecognised token) leaves
 * the activity ownerless, which the UI reads as Nova's own call - matching
 * how those rows were emitted.
 */
function isToolActivityOwner(value: unknown): value is ToolActivityOwner {
  return (
    value === "nova" ||
    value === "coding-specialist" ||
    value === "research-agent" ||
    value === "thinker-agent" ||
    value === "vm-agent"
  );
}

/**
 * The actor a tool activity belongs to, as a short label and a one-sentence
 * plain-English explanation of who ran it. `nova` is both what new rows
 * carry and the default for ownerless rows written before the field existed.
 */
export type ToolActivityActor = {
  owner: ToolActivityOwner;
  /** Short name shown on the badge, e.g. "Coding specialist". */
  label: string;
  /**
   * Plain-English explanation of who made the call and how it got there, for
   * the badge's tooltip text.
   */
  description: string;
};

export function toolActivityActor(
  activity: ToolActivity
): ToolActivityActor {
  const owner = activity.owner ?? ownerOfCall(activity.name);
  switch (owner) {
    case "coding-specialist":
      return {
        owner,
        label: "Coding specialist",
        description: "A specialist Nova delegated the coding to - not Nova itself. It reads, writes and runs files in your workspace on its own.",
      };
    case "research-agent":
      return {
        owner,
        label: "Research agent",
        description: "A specialist Nova delegated the research to - not Nova itself.",
      };
    case "thinker-agent":
      return {
        owner,
        label: "Thinker",
        description: "A specialist Nova delegated this analysis to - not Nova itself.",
      };
    case "vm-agent":
      return {
        owner,
        label: "VM agent",
        description: "A specialist Nova delegated this task to - not Nova itself. It runs in the workspace sandbox.",
      };
    default:
      return {
        owner: "nova",
        label: "Nova",
        description: "Called directly by Nova, on your behalf.",
      };
  }
}

/**
 * The actor for rows that carry no `owner` field (written before the field
 * existed): delegation tools were always sub-agent calls even then, so their
 * rows still get the specialist's badge - never Nova's. Everything the main
 * agent called itself stays Nova.
 */
function ownerOfCall(name: string): ToolActivityOwner {
  switch (name) {
    case "editor":
    case "code_task":
      return "coding-specialist";
    case "research_web":
      return "research-agent";
    case "thinker":
      return "thinker-agent";
    case "run_vm_task":
      return "vm-agent";
    default:
      return "nova";
  }
}

/**
 * Whether a tool activity ran on a sub-agent rather than on Nova itself.
 * Drives the indented "inside the delegation" styling.
 */
export function isDelegatedToolActivity(activity: ToolActivity): boolean {
  return toolActivityActor(activity).owner !== "nova";
}

function parseStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return {};
    record[key] = entry;
  }
  return record;
}

type ChatReconciliation = {
  userCommitted: boolean;
  replyCommitted: boolean;
  liveActivities: ToolActivity[];
};

/**
 * Decides which optimistic bubbles are still needed on top of the persisted
 * conversation. Because the server persists the user message, tool rows, and
 * the assistant reply while the same content is streamed optimistically, the
 * UI must not render both copies (duplicates) nor drop a reply before its
 * persisted copy exists (flicker / missing messages).
 *
 * `baselineMessageId` is the highest persisted id at submit time. Only records
 * with a higher id belong to the current submission, so an identical prompt or
 * reply sent twice is never mistaken for the earlier one (commit identity is
 * the record id, not its content).
 */
export function reconcileChatMessages(
  persisted: PersistedChatMessage[],
  baselineMessageId: number,
  pendingUserContent: string,
  streamingContent: string,
  toolActivities: ToolActivity[]
): ChatReconciliation {
  const submitted = persisted.filter(message => message.id > baselineMessageId);
  const userCommitted = Boolean(
    pendingUserContent && submitted.some(message => message.role === "user")
  );
  // Internal bookkeeping rows (tool activity, specialist acceptance, the
  // workflow-mode marker) are written with the assistant role but are not
  // replies - counting one as the committed reply would hide the reply still
  // streaming in.
  const replyCommitted = Boolean(
    streamingContent &&
      submitted.some(
        message =>
          message.role === "assistant" &&
          !isInternalChatMessage(message.content, message.role)
      )
  );
  const persistedToolIds = new Set<string>();
  for (const message of submitted) {
    const persistedTool = parsePersistedToolActivity(message.content);
    if (persistedTool) persistedToolIds.add(persistedTool.id);
  }
  const liveActivities = toolActivities.filter(
    activity => !persistedToolIds.has(activity.id)
  );
  return { userCommitted, replyCommitted, liveActivities };
}

type ChatListItem =
  | { kind: "message"; message: PersistedChatMessage }
  | { kind: "toolRun"; activities: ToolActivity[] };

/**
 * The server prefixes every agent-team reply with `[Name] ` so the reader can
 * tell which teammate spoke; live streamed text carries no such prefix. Any
 * content comparison between a live segment and its ledger row has to ignore
 * the attribution, or the streamed copy never hands over to its persisted row
 * and the turn shows both - out of order - until a reload settles it.
 */
const TEAM_REPLY_ATTRIBUTION = /^\[[^\]\n]{1,80}\]\s+/;

function stripReplyAttribution(content: string): string {
  return content.replace(TEAM_REPLY_ATTRIBUTION, "").trim();
}

/**
 * Folds the persisted transcript into render items: consecutive tool-activity
 * rows merge into a single `toolRun` item so the chat can render them as one
 * collapsible "Used N tools" group instead of a stack of standalone chips.
 * Every other message passes through unchanged, in order.
 */
export function groupPersistedChatItems(
  messages: PersistedChatMessage[]
): ChatListItem[] {
  return groupActivityRuns(
    messages,
    message => parsePersistedToolActivity(message.content, message.createdAt),
    message => ({ kind: "message" as const, message })
  );
}

/**
 * One renderable entry of the current turn, in the order it happened. `key`
 * identifies the row across re-renders: the persisted message id for ledger
 * rows, the live-segment index for live rows. Array indices would make React
 * reuse one row's DOM node for a different row as the list changes shape
 * (optimistic user bubble to ledger row, live segment to ledger reply),
 * replaying the entry animation or flashing stale content.
 */
export type TurnRenderItem =
  | {
      kind: "user";
      key: string;
      messageId: number;
      content: string;
      pending: boolean;
      createdAt?: string | Date | null;
    }
  | {
      kind: "reply";
      key: string;
      messageId: number;
      content: string;
      live: boolean;
      createdAt?: string | Date | null;
      /**
       * The web sources this reply gathered, read from the citations row that
       * names this reply. Attached after the rows are built (see
       * `citationsByReplyId`), so only settled replies carry it.
       */
      citations?: MessageCitation[];
    }
  | {
      kind: "toolRun";
      key: string;
      activities: ToolActivity[];
      live: boolean;
      createdAt?: string | Date | null;
    };

/**
 * A live thinking block - or a running thinker streaming its accumulated
 * reasoning/analysis - that is at least as long as its polled ledger row is
 * newer than that row. Both only accumulate, so length orders them; the
 * server streams on a fast beat and persists on a slower one, and without
 * this a poll landing between the two would render the shorter row and
 * visibly roll the panel back. A settled ledger row always wins: its detail
 * is the finished result, not a mid-stream snapshot.
 */
function liveThinkingIsFresher(
  live: ToolActivity,
  ledger: ToolActivity
): boolean {
  const streamed =
    (live.name === "thinking" && ledger.name === "thinking") ||
    (live.name === "thinker" &&
      ledger.name === "thinker" &&
      ledger.state === "running");
  if (!streamed) return false;
  return (live.detail ?? "").length >= (ledger.detail ?? "").length;
}

/**
 * Lays the current turn out in the order it actually happened: what the user
 * asked, what Nova said, the tools it called, what it said next, and finally
 * the reply. This is what keeps an intro line ("let me check that") above the
 * tools it announced - drawing every tool row first and one accumulated text
 * bubble after it left that line stranded below its own tools, which read as
 * if Nova had used the tools before saying anything.
 *
 * The persisted ledger is the skeleton: the server appends rows in
 * chronological order (the announcing text, then the tools it announced, then
 * the next text), so walking those rows in order keeps the turn in sequence
 * whether the browser watched it stream or is reading it back later. The live
 * transcript fills in only what the ledger does not hold yet - the segment
 * still streaming and tools whose rows have not landed - and it is always the
 * newest content, so it appends after the ledger rows. A tool the poller has
 * already delivered renders from its ledger row instead of a second live copy,
 * so a completed call never jumps back above the text around it. A live text
 * segment drops out once its ledger row exists, in order, so a persisted row
 * (or a rephrased end-of-run reply) never duplicates the streamed bubble.
 */
export function buildTurnItems({
  messages,
  liveEvents,
  pendingUserContent,
  userCommitted,
  streaming = false,
}: {
  /** Persisted rows belonging to this turn (ids above the submission baseline). */
  messages: PersistedChatMessage[];
  /** The browser's live transcript, in arrival order. */
  liveEvents: LiveChatEvent[];
  pendingUserContent: string;
  userCommitted: boolean;
  /**
   * True while the run is still in flight. A live segment no ledger row has
   * matched yet is the text currently streaming, not a superseded draft, so
   * the closing-reply rule must not hide it mid-run (that made the reply
   * blink out whenever an interim narration row became the last ledger row).
   */
  streaming?: boolean;
}): TurnRenderItem[] {
  const items: TurnRenderItem[] = [];
  const ledgerActivities = new Map<string, ToolActivity>();
  const ledgerReplies: string[] = [];
  for (const message of messages) {
    const activity = parsePersistedToolActivity(
      message.content,
      message.createdAt
    );
    if (activity) ledgerActivities.set(activity.id, activity);
    else if (message.role === "assistant") ledgerReplies.push(message.content);
  }
  const liveItems = groupLiveChatItems(liveEvents);
  const liveActivityById = new Map<string, ToolActivity>();
  for (const item of liveItems) {
    if (item.kind !== "toolRun") continue;
    for (const activity of item.activities)
      liveActivityById.set(activity.id, activity);
  }

  // The optimistic bubble stands in for the user's row until the server
  // persists it; afterwards the ledger copy takes its place in the skeleton
  // below, keeping the user's row interleaved with the tools and replies that
  // followed it. A run started elsewhere (Telegram, a reload) has no
  // optimistic bubble at all, so its whole turn - every user row and every
  // tool run - comes from the ledger in order.
  if (Boolean(pendingUserContent) && !userCommitted)
    items.push({
      kind: "user",
      key: "user-pending",
      messageId: 0,
      content: pendingUserContent,
      pending: true,
    });

  // Which live text segments the ledger has already recorded. Matched in
  // order, and a mismatch does not advance the pointer: a segment the server
  // does not persist (a superseded draft) cannot hide a later one it did. The
  // ending comparison covers a segment that grew past its ledger row - the
  // streamed text plus the reply the model restated in end_turn.
  let ledgerReplyIndex = 0;
  const liveTextCommitted = liveItems.map(item => {
    if (item.kind !== "text") return false;
    const ledgerCopy = ledgerReplies[ledgerReplyIndex];
    if (ledgerCopy === undefined) return false;
    // Attribution is stripped on both sides: a team-chat ledger row reads
    // `[Mira] the reply` while the streamed segment is just `the reply`.
    const ledger = stripReplyAttribution(ledgerCopy);
    const live = stripReplyAttribution(item.content);
    if (ledger.length === 0 || !(live === ledger || live.endsWith(ledger)))
      return false;
    ledgerReplyIndex += 1;
    return true;
  });

  // The turn's closing reply is a text row with no tool row after it. Once it
  // lands, the ledger is the record of what Nova said, so any live segment it
  // did not match (a superseded draft, or narration the model restated in
  // end_turn) drops out instead of trailing or duplicating the reply.
  const lastMessage = messages[messages.length - 1];
  const closingReplyPersisted = Boolean(
    lastMessage &&
      lastMessage.role === "assistant" &&
      !parsePersistedToolActivity(lastMessage.content)
  );

  // The ledger skeleton, in the order those rows were written.
  for (const item of groupPersistedChatItems(messages)) {
    if (item.kind === "toolRun")
      items.push({
        kind: "toolRun",
        key: `tools-${item.activities[0].id}`,
        live: false,
        createdAt: item.activities[0].createdAt ?? null,
        activities: item.activities.map(activity => {
          const ledger = ledgerActivities.get(activity.id) ?? activity;
          const live = liveActivityById.get(activity.id);
          // Thinking streams faster than it persists, so a poll can deliver a
          // shorter row than the live copy; the live text wins there.
          return live && liveThinkingIsFresher(live, ledger) ? live : ledger;
        }),
      });
    else if (item.message.role === "user")
      items.push({
        kind: "user",
        key: `user-${item.message.id}`,
        messageId: item.message.id,
        content: item.message.content,
        pending: false,
        createdAt: item.message.createdAt ?? null,
      });
    else
      items.push({
        kind: "reply",
        key: `reply-${item.message.id}`,
        messageId: item.message.id,
        content: item.message.content,
        live: false,
        createdAt: item.message.createdAt ?? null,
      });
  }

  // The live tail: the segment still streaming and any tool whose row has not
  // been polled in yet. Everything already in the ledger stays where the
  // ledger put it - except a live text segment that arrived BEFORE a tool
  // whose row already landed. That line is anchored above the tool run it
  // announced instead of trailing the whole turn; appending it to the tail
  // made the announcing line render below its own tool, which read as if the
  // tool had run before Nova said anything (the ledger only records narration
  // at round end, so mid-round the text was live while its tool was already
  // saved).
  const anchored: Array<{ before: string; item: TurnRenderItem }> = [];
  const tail: TurnRenderItem[] = [];
  for (let index = 0; index < liveItems.length; index += 1) {
    const item = liveItems[index];
    if (item.kind === "text") {
      // While the run is live, an unmatched segment is the reply still
      // arriving: show it. Only a settled turn treats unmatched text as a
      // superseded draft the persisted ledger has already replaced.
      if (!liveTextCommitted[index] && (streaming || !closingReplyPersisted)) {
        const replyItem: TurnRenderItem = {
          kind: "reply",
          key: `live-reply-${index}`,
          messageId: 0,
          content: item.content,
          live: true,
        };
        // The first tool that followed this segment in the live transcript:
        // if its ledger row is already in the skeleton, sit above that run.
        const nextToolId = nextToolActivityId(liveItems, index);
        const anchor = nextToolId
          ? items.find(
              entry =>
                entry.kind === "toolRun" &&
                entry.activities.some(activity => activity.id === nextToolId)
            )
          : undefined;
        if (anchor) anchored.push({ before: anchor.key, item: replyItem });
        else tail.push(replyItem);
      }
      continue;
    }
    const activities = item.activities.filter(
      activity => !ledgerActivities.has(activity.id)
    );
    if (activities.length > 0)
      tail.push({
        kind: "toolRun",
        key: `live-tools-${item.activities[0].id}`,
        activities,
        live: true,
      });
  }

  // Splice the anchored lines in ahead of their tool runs, keeping the
  // anchored order within one anchor.
  const positioned: TurnRenderItem[] = [];
  for (const entry of items) {
    for (const pending of anchored)
      if (pending.before === entry.key) positioned.push(pending.item);
    positioned.push(entry);
  }

  return positioned.concat(tail);
}

/**
 * The longest argument preview the server emits for a tool step. Anything at
 * or past this length may be cut short, so two such previews cannot prove two
 * calls are the same call.
 */
export const TOOL_ARGS_PREVIEW_LIMIT = 500;

/**
 * Drops a failed tool call the agent recovered from, one user turn at a time.
 * When the same call (same tool, same arguments) runs again later in that turn
 * and that attempt did not fail, the earlier failure was just a retry on the
 * way to success, so it is not announced. A failure with no successful retry
 * stays visible, and a call whose arguments may be truncated is never matched.
 * Recovery state resets at each user row, so an earlier turn's failure cannot
 * be cleared by a later turn's call. Emptied runs are dropped; the remaining
 * rows keep their keys.
 */
export function hideRecoveredFailures(rows: TurnRenderItem[]): TurnRenderItem[] {
  const result: TurnRenderItem[] = [];
  let turn: TurnRenderItem[] = [];
  let changed = false;
  const flush = () => {
    const filtered = hideRecoveredFailuresInTurn(turn);
    if (filtered !== turn) changed = true;
    result.push(...filtered);
    turn = [];
  };
  for (const row of rows) {
    if (row.kind === "user") {
      flush();
      result.push(row);
    } else {
      turn.push(row);
    }
  }
  flush();
  return changed ? result : rows;
}

function hideRecoveredFailuresInTurn(items: TurnRenderItem[]): TurnRenderItem[] {
  const ordered = items.flatMap(item =>
    item.kind === "toolRun" ? item.activities : []
  );
  // A call is identified by who made it as well as what it was: a sub-agent's
  // identical call succeeding must not clear Nova's own failure.
  const callKey = (activity: ToolActivity): string | null => {
    const owner = toolActivityActor(activity).owner;
    const args = activity.args?.arguments;
    if (typeof args === "string") {
      if (args.length >= TOOL_ARGS_PREVIEW_LIMIT) return null;
      return `${owner}\u0000${activity.name}\u0000${args}`;
    }
    return `${owner}\u0000${activity.name}\u0000${JSON.stringify(activity.args ?? {})}`;
  };
  // Walk newest-first so each failure sees every later attempt.
  const laterSucceeded = new Set<string>();
  const recovered = new Set<ToolActivity>();
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const activity = ordered[index];
    const key = callKey(activity);
    if (key === null) continue;
    if (activity.state === "failed") {
      if (laterSucceeded.has(key)) recovered.add(activity);
    } else {
      laterSucceeded.add(key);
    }
  }
  if (recovered.size === 0) return items;
  const result: TurnRenderItem[] = [];
  for (const item of items) {
    if (item.kind !== "toolRun") {
      result.push(item);
      continue;
    }
    const activities = item.activities.filter(
      activity => !recovered.has(activity)
    );
    if (activities.length > 0) result.push({ ...item, activities });
  }
  return result;
}

/**
 * Collapses persisted tool-activity rows to one entry per activity id,
 * keeping the LATEST state at its position (running → completed/failed).
 * Other messages pass through untouched and order is preserved.
 */
export function dedupeToolActivityMessages(
  messages: PersistedChatMessage[]
): PersistedChatMessage[] {
  // Parse each row once: the filter below would otherwise re-parse every
  // tool row up to three times. The indexes live in a Map rather than a plain
  // object so an id such as "__proto__" is stored like any other string.
  const activityIds = messages.map(
    message => parsePersistedToolActivity(message.content)?.id ?? null
  );
  const lastIndexOf = new Map<string, number>();
  activityIds.forEach((id, index) => {
    if (id !== null) lastIndexOf.set(id, index);
  });
  return messages.filter((_, index) => {
    const id = activityIds[index];
    return id === null || lastIndexOf.get(id) === index;
  });
}
