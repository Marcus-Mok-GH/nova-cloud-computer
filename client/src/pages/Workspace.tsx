import DashboardLayout from "@/components/DashboardLayout";
import PromptModelControls from "@/components/PromptModelControls";
import { GettingStartedChecklist } from "@/components/GettingStartedChecklist";
import { useTranslation } from "@/contexts/LanguageContext";
import NovaLogo from "@/components/NovaLogo";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import { useThreadScroll } from "@/hooks/useThreadScroll";
import {
  effortOptionsForModel,
  FREE_CHAT_MODEL_ID,
  PUBLIC_CHAT_MODELS,
  type EffortId,
} from "@shared/publicModels";
import { MarkdownText } from "@/lib/markdown";
import { BROWSE_TOOL_NAME, ToolRunView } from "@/lib/toolActivityLine";
import { BrowserSessionPanel } from "@/components/BrowserSessionPanel";
import { BrowserLivestream } from "@/components/BrowserLivestream";
import { WorkingAnimation } from "@/components/WorkingAnimation";
import {
  citationsByReplyId,
  buildTurnItems,
  hideRecoveredFailures,
  chatWorkflowMode,
  dedupeToolActivityMessages,
  groupPersistedChatItems,
  isContinuationPrompt,
  isInternalChatMessage,
  latestFollowUpSuggestions,
  parsePersistedToolActivity,
  reconcileChatMessages,
  type ChatWorkflowMode,
  type ToolActivity,
  type TurnRenderItem,
} from "@/lib/chatMessages";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  CornerDownLeft,
  History,
  ImagePlus,
  Loader2,
  MessageSquareText,
  Paperclip,
  Settings2,
  Square,
} from "lucide-react";
// JSX compiles to React.createElement in this build (classic runtime), so the
// default React binding must stay imported even without explicit React.* calls.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import {
  LEGACY_AI_UNAVAILABLE_PREFIX,
  AI_UNAVAILABLE_PREFIX,
} from "@shared/const";
import { latestGoalState } from "@shared/goal";
import { latestPlanApprovalState } from "@shared/planApproval";
import { SLASH_COMMANDS, type SlashCommand } from "@shared/commands";
import { SLASH_MENU_ID, SlashCommandMenu } from "@/components/SlashCommandMenu";
import { GoalBadge } from "@/components/GoalBadge";
import { ModelSelector } from "@/components/ModelSelector";
import { PersonalitySelector } from "@/components/PersonalitySelector";
import {
  matchSlashCommands,
  slashCommandInsertion,
  slashCommandQuery,
} from "@/lib/slashCommands";
import { exchangeNeonVerifierAndGetJwt, neonAuth } from "@/lib/neonAuth";
import { toast } from "sonner";
import { useWorkspaceChat } from "@/hooks/useWorkspaceChat";
import { useAgentDoneTabBadge } from "@/hooks/useAgentDoneTabBadge";
import { dragCarriesFiles, isDesktopDragDrop } from "@/lib/fileAttachments";
import {
  AttachmentTray,
  CopyMessageButton,
  EnvVarRequestComposer,
  MessageCitations,
  RegenerateMessageButton,
  SpeakMessageButton,
  TurnTimestamp,
  WorkspaceError,
} from "@/components/workspaceChat";
import { TrialEndedNotice } from "@/components/TrialEndedNotice";

export { teamPlanKickoff } from "@/hooks/useWorkspaceChat";

function PinnedBrowserSession({ recordingId }: { recordingId?: string }) {
  // The stream remounts inside the recording panel when its ID arrives.
  const [lastFrame, setLastFrame] = useState<string>();
  return recordingId ? (
    <BrowserSessionPanel
      recordingId={recordingId}
      active
      initialFrame={lastFrame}
    />
  ) : (
    <BrowserLivestream active onFrame={setLastFrame} />
  );
}

/**
 * Existing accounts on a throwaway mailbox stay signed in, but Nova-hosted
 * compute and the daily usage limit are off. The only way forward is
 * a lasting address or a machine they connect themselves.
 */
function DisposableAccountNotice() {
  return (
    <div
      data-testid="disposable-account-notice"
      className="rise-in w-full max-w-2xl rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] p-5 text-center dark:border-amber-400/25 dark:bg-amber-400/[0.08]"
    >
      <p className="font-medium text-foreground">
        This account uses a temporary email address
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        Daily usage and hosted virtual machines are turned off. Connect your own
        machine over SSH from Settings → Connections, or use another connection
        there.
      </p>
      <a
        href="/app/settings?tab=connections"
        className="mt-4 inline-flex items-center gap-2 rounded-full bg-foreground px-5 py-2.5 text-sm font-medium text-background transition hover:opacity-90 dark:bg-white dark:text-black"
      >
        Open Connections
      </a>
    </div>
  );
}

/** Coerces a ledger timestamp (tRPC sends ISO strings) to epoch ms, or null. */
function toEpochMs(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? null : time;
  }
  if (typeof value === "string" && value.trim()) {
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? null : time;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

/**
 * The tool rows of one tool-run group with their timestamps, or null when
 * the group carries none. Dates a ledger-only run for its "Worked for …"
 * label and tells whether a group belongs to the run the hook watched.
 */
function toolRunSpan(
  row: Extract<TurnRenderItem, { kind: "toolRun" }>
): { first: number; last: number } | null {
  const times = row.activities
    .map(activity => toEpochMs(activity.createdAt))
    .filter((value): value is number => value !== null);
  if (times.length === 0) return null;
  return { first: Math.min(...times), last: Math.max(...times) };
}

/**
 * How long one finished tool run took, in seconds, for its "Worked for …"
 * label. The hook freezes the duration of the one run it watched
 * end-to-end; that full span belongs only to the group that represents
 * the whole watched run - it starts no earlier than the run, settles no
 * later than the run did, and no other tool group falls inside it (a
 * reply can split one run into several groups, and a later run the poll
 * never saw working must not inherit the span). Every other group is
 * dated from its own boundaries: its turn's user message to its last
 * tool row, or first-to-last call when the user row carries no timestamp.
 * Undefined when neither source can date the group, so it keeps its
 * outcome headline.
 */
function rowDurationSec(
  row: Extract<TurnRenderItem, { kind: "toolRun" }>,
  turnStartedAtMs: number | null,
  runStartedAt: number | null,
  runDurationSec: number | null,
  watchedSpan: { first: number; last: number } | null
): number | undefined {
  if (row.live) return runDurationSec ?? undefined;
  const span = toolRunSpan(row);
  if (!span) return undefined;
  if (
    runDurationSec !== null &&
    runStartedAt !== null &&
    watchedSpan !== null &&
    span.first >= runStartedAt &&
    span.last <= runStartedAt + runDurationSec * 1000 &&
    watchedSpan.first >= span.first &&
    watchedSpan.last <= span.last
  )
    return runDurationSec;
  const startAt =
    turnStartedAtMs !== null && turnStartedAtMs <= span.first
      ? turnStartedAtMs
      : span.first;
  return span.last > startAt ? (span.last - startAt) / 1000 : undefined;
}

/**
 * The Nova workspace screen: the Overview home page (headline + connectors)
 * when no conversation is open, and the thread view with its composer once a
 * chat is selected.
 */
export default function Workspace() {
  const computer = trpc.workspace.computer.useQuery(undefined, {
    retry: false,
  });
  const utils = trpc.useUtils();
  const [, setLocation] = useLocation();
  const search = useSearch();
  const [approvalInstructionsByChat, setApprovalInstructionsByChat] = useState<
    Record<string, string>
  >({});
  const chatId =
    typeof window === "undefined"
      ? undefined
      : new URLSearchParams(window.location.search).get("chatId") || undefined;
  const {
    draft,
    setDraft,
    composerAttachments,
    setComposerAttachments,
    preparingAttachments,
    composerImageInputRef,
    addChatAttachments,
    canSendComposer,
    submit,
    sendMessage,
    handleRegenerate,
    savedMessages,
    queueNotice,
    priorityNotice,
    agentIsWorking,
    composerBusy,
    canStopRun,
    pendingUserContent,
    runStartedAt,
    runDurationSec,
    streamError,
    baselineMessageId,
    liveEvents,
    stopLedgerCutoffId,
    settledWhileAway,
    revertChat,
    userScrolledUpRef,
    pendingEnvVarRequests,
    fulfillEnvVarRequest,
    dismissEnvVarRequest,
    fulfillingEnvVarRequest,
  } = useWorkspaceChat({ chatId, utils, computer });

  // A finished run that landed while the reader was in another tab gets a red
  // dot on the tab icon. Queue admission counts as busy so a queued turn's
  // early [DONE] cannot badge before the worker actually starts.
  useAgentDoneTabBadge({
    chatId,
    isWorking: agentIsWorking || Boolean(queueNotice),
  });

  // Keep these hooks above route-dependent returns: switching between the
  // overview and a chat must not change the number of hooks in this component.
  const { t } = useTranslation();
  const onboardingState = trpc.auth.onboarding.useQuery(undefined, {
    retry: false,
  });

  // A draft handed over by the first-run onboarding: seed the composer, then
  // clear it from the URL so a refresh does not re-seed it. This is what makes
  // the first screen read as the visitor's, not a blank box.
  useEffect(() => {
    const params = new URLSearchParams(search);
    const seeded = params.get("draft");
    if (!seeded) return;
    setDraft(seeded);
    params.delete("draft");
    const rest = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${rest ? `?${rest}` : ""}`
    );
  }, [search, setDraft]);
  // While the agent waits on a value only the user can supply (a set_env_var
  // request), the composer becomes a secure value input instead of the
  // message box - hidden while a run is working, so Stop stays reachable.
  const pendingEnvVarRequest =
    !composerBusy && pendingEnvVarRequests.length > 0
      ? pendingEnvVarRequests[0]
      : undefined;

  // The whole scroll layer - pin, gesture gate, scroll-to-bottom button and
  // the ?scrollDebug overlay - lives in one hook, keyed off the thread's own
  // size (ResizeObserver) so any height change re-pins while following.
  const {
    viewportRef,
    contentRef,
    debugMode,
    debugEntries,
    showScrollToBottom,
    scrollToBottom,
    handleViewportScroll,
    markViewportGesture,
  } = useThreadScroll(chatId, userScrolledUpRef);

  // Desktop drag & drop: while files hover the chat, an overlay invites the
  // drop and any file lands in the composer tray (images through the image
  // pipeline, everything else as a workspace upload). Entering/leaving child
  // elements is counted so the overlay survives the pointer crossing nested
  // elements. Touch devices are skipped - the affordance is desktop-only.
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const filesDraggedOver = (event: React.DragEvent) =>
    isDesktopDragDrop() && dragCarriesFiles(event.dataTransfer?.types);
  const handleDragEnter = (event: React.DragEvent) => {
    if (!filesDraggedOver(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDraggingFiles(true);
  };
  const handleDragOver = (event: React.DragEvent) => {
    if (!filesDraggedOver(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };
  const handleDragLeave = () => {
    if (!draggingFiles) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingFiles(false);
  };
  const handleDrop = (event: React.DragEvent) => {
    if (!dragCarriesFiles(event.dataTransfer?.types)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDraggingFiles(false);
    const files = event.dataTransfer?.files;
    if (files?.length)
      void addChatAttachments(
        setComposerAttachments,
        composerAttachments,
        Array.from(files)
      );
  };

  // Slash commands: a "/" at the start of the composer offers the commands a
  // conversation understands, fuzzy-matched as the user keeps typing. The menu
  // only borrows the keyboard while it is open - once it closes (a space, a
  // pick, or Escape) Enter sends the message exactly as it always did.
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const slashQuery = slashCommandQuery(draft);
  const slashMatches = useMemo(
    () =>
      slashQuery === null || slashMenuDismissed
        ? []
        : matchSlashCommands(SLASH_COMMANDS, slashQuery),
    [slashQuery, slashMenuDismissed]
  );
  const slashMenuOpen = slashMatches.length > 0;
  // Clamped rather than trusted: a shrinking result list must still leave a
  // command highlighted.
  const activeSlashIndex = Math.min(
    slashActiveIndex,
    Math.max(0, slashMatches.length - 1)
  );
  const activeSlashCommand = slashMatches[activeSlashIndex];

  // Each new query starts its own highlight, and Escape's dismissal lasts only
  // until the next keystroke.
  useEffect(() => {
    setSlashActiveIndex(0);
    setSlashMenuDismissed(false);
  }, [slashQuery]);

  const pickSlashCommand = (command: SlashCommand) => {
    setDraft(slashCommandInsertion(command));
    const composer = composerRef.current;
    if (!composer) return;
    // Replacing the value can leave the caret at the start, so put it after the
    // command we just inserted, ready for the task it takes.
    requestAnimationFrame(() => {
      composer.focus();
      composer.setSelectionRange(composer.value.length, composer.value.length);
    });
  };

  const handleComposerKeyDown = (
    event: React.KeyboardEvent<HTMLTextAreaElement>
  ) => {
    if (slashMenuOpen) {
      const step = (delta: number) => {
        event.preventDefault();
        setSlashActiveIndex(
          index => (index + delta + slashMatches.length) % slashMatches.length
        );
      };
      if (event.key === "ArrowDown") return step(1);
      if (event.key === "ArrowUp") return step(-1);
      // Enter picks the highlighted command instead of sending: a half-typed
      // command should complete, never leave as a message. Shift+Enter still
      // opens a new line, which ends the command and closes the menu.
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        if (activeSlashCommand) pickSlashCommand(activeSlashCommand);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashMenuDismissed(true);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit(event);
    }
  };

  // The chatId reset, the auto-follow pin and the ?scrollDebug install all
  // live in useThreadScroll: the pin follows the thread's own ResizeObserver
  // instead of a hand-listed set of render deps, so a height change no
  // dependency names (an image decoding, a shrink clamping the scroll) still
  // re-pins the view while the reader is following.

  // The header shows the chat's title, which the server auto-renames a moment
  // after a run finishes. When work transitions to done, refresh the workspace
  // query (and once more shortly after) so the renamed title appears without
  // waiting for a window refocus.
  const prevWorkingRef = useRef(false);
  useEffect(() => {
    const wasWorking = prevWorkingRef.current;
    prevWorkingRef.current = agentIsWorking;
    if (!chatId || wasWorking === agentIsWorking || agentIsWorking) return;
    void utils.workspace.computer.invalidate();
    const timer = setTimeout(
      () => void utils.workspace.computer.invalidate(),
      5000
    );
    return () => clearTimeout(timer);
  }, [agentIsWorking, chatId, utils]);

  // Persisted failure replies are marked with the (legacy) prefix; the raw
  // detail after it may name an internal service, so only fixed, generic
  // copy is ever rendered here.
  const isUnavailableReply = (content: string) =>
    content.startsWith(AI_UNAVAILABLE_PREFIX) ||
    content.startsWith(LEGACY_AI_UNAVAILABLE_PREFIX);

  useEffect(() => {
    if (typeof window === "undefined" || !neonAuth) return;
    const params = new URLSearchParams(window.location.search);
    const verifier = params.get("verifier");
    if (!verifier) return;
    void (async () => {
      try {
        const jwt = await exchangeNeonVerifierAndGetJwt(neonAuth);
        if (jwt) {
          params.delete("verifier");
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${params.toString() ? "?" + params.toString() : ""}`
          );
          setLocation("/app");
        }
      } catch (err) {
        console.warn(
          "[Workspace] Failed to exchange Neon verifier",
          err instanceof Error ? err.message : err
        );
      }
    })();
  }, []);

  // The overview's task-prompt model + effort selection. Declared before any
  // early return so the hook count is identical whether or not a chat is open:
  // submitting the prompt navigates to a chat, and declaring these below the
  // `if (chatId)` return would drop hooks on that re-render (React error #300).
  const createChat = trpc.chats.create.useMutation({
    onSuccess: () => {
      void utils.workspace.chats.invalidate();
      void utils.workspace.computer.invalidate();
    },
  });
  const subscription = trpc.billing.subscription.useQuery(undefined, {
    retry: false,
  });
  // The free plan is a 14-day trial, not a forever tier: once the window
  // closes and no Pro entitlement covers the account, the composers lock and
  // the upgrade CTA is the only way forward. The server enforces the same
  // rule on every AI path; this is the UI mirror. Unknown while the query is
  // in flight reads active so a slow network never locks a paying account.
  const accessActive = subscription.data?.accessActive ?? true;
  const disposableEmail = Boolean(subscription.data?.disposableEmail);
  const [selectedModelId, setSelectedModelId] = useState(FREE_CHAT_MODEL_ID);
  const [selectedEffortId, setSelectedEffortId] = useState<EffortId>("auto");
  const [startingSession, setStartingSession] = useState(false);

  if (computer.isError)
    return <WorkspaceError onRetry={() => computer.refetch()} />;
  if (chatId) {
    const ledgerRows = savedMessages.data ?? [];
    // While a stop is being carried out, hold the ledger at the rows that were
    // on screen when the button was pressed: rows the server persists while it
    // winds the run down must not make the transcript grow under the reader.
    const persisted =
      stopLedgerCutoffId > 0
        ? ledgerRows.filter(message => message.id <= stopLedgerCutoffId)
        : ledgerRows;
    // The newest reply's follow-up chips, read from the ledger so a reload
    // shows the same suggestions. They are hidden while a run is in flight -
    // the suggestions describe a settled turn, and a tap mid-run would only
    // queue behind it - and they go stale the moment the reader replies.
    const followUpSuggestions = agentIsWorking
      ? []
      : latestFollowUpSuggestions(persisted);
    // The web sources each reply gathered, read from the internal rows that
    // name their reply, so a reload shows the same list under the same reply.
    const citationsByReply = citationsByReplyId(persisted);
    // The autonomous goal this conversation is chasing (from the same ledger
    // rows the server reads), shown as a header badge. Null for a chat that
    // never had one, or whose goal the user cleared.
    const chatGoal = latestGoalState(persisted);
    const planApprovalState = latestPlanApprovalState(persisted);
    // Internal bookkeeping rows (tool activity is rendered separately,
    // acceptance markers never) stay out of the visible bubble list.
    const visibleMessages = dedupeToolActivityMessages(
      persisted.filter(
        message =>
          parsePersistedToolActivity(message.content) ||
          !isInternalChatMessage(message.content, message.role)
      )
    );
    const liveTextContent = liveEvents.reduce(
      (acc, event) => (event.kind === "text" ? acc + event.content : acc),
      ""
    );
    const liveTools = liveEvents.flatMap(event =>
      event.kind === "tool" ? [event.activity] : []
    );
    const { userCommitted, liveActivities } = reconcileChatMessages(
      persisted,
      baselineMessageId,
      pendingUserContent,
      liveTextContent,
      liveTools
    );
    // Rows written before this submission read as settled history. Everything
    // above the baseline is this turn, laid out as one arrival-ordered
    // timeline - user, what Nova said, the tools it used, what it said next -
    // so a line written before calling tools stays above those tools instead
    // of being left behind below them.
    const unfilteredRows: TurnRenderItem[] = [];
    for (const item of groupPersistedChatItems(
      visibleMessages.filter(message => message.id <= baselineMessageId)
    )) {
      if (item.kind === "toolRun")
        unfilteredRows.push({
          kind: "toolRun",
          key: `tools-${item.activities[0].id}`,
          activities: item.activities,
          live: false,
          createdAt: item.activities[0].createdAt ?? null,
        });
      else if (item.message.role === "user")
        unfilteredRows.push({
          kind: "user",
          key: `user-${item.message.id}`,
          messageId: item.message.id,
          content: item.message.content,
          pending: false,
          createdAt: item.message.createdAt ?? null,
        });
      else
        unfilteredRows.push({
          kind: "reply",
          key: `reply-${item.message.id}`,
          messageId: item.message.id,
          content: item.message.content,
          live: false,
          createdAt: item.message.createdAt ?? null,
        });
    }
    unfilteredRows.push(
      ...buildTurnItems({
        messages: visibleMessages.filter(
          message => message.id > baselineMessageId
        ),
        liveEvents,
        pendingUserContent,
        userCommitted,
        streaming: agentIsWorking,
      })
    );
    // Recovered failures drop out per user turn, across history and this turn.
    // Every settled reply then carries its own sources into the renderer,
    // which folds them into a collapsible under that reply.
    const rows = hideRecoveredFailures(unfilteredRows).map(row =>
      row.kind === "reply" && row.messageId > 0
        ? { ...row, citations: citationsByReply.get(row.messageId) }
        : row
    );
    // "Nova" labels the first thing it says in a turn, exactly once.
    const novaLeadsRow = (index: number) =>
      index === 0 || rows[index - 1].kind === "user";
    // A reloaded chat has a zero baseline, so the baseline alone cannot
    // distinguish its current run from earlier turns in the ledger.
    const currentTurnStartIndex = rows.findLastIndex(
      row => row.kind === "user"
    );
    const isActiveToolRun = (row: TurnRenderItem, index: number) =>
      row.kind === "toolRun" &&
      agentIsWorking &&
      (row.live ||
        (index > currentTurnStartIndex &&
          (!pendingUserContent || userCommitted) &&
          persisted.some(
            message =>
              message.id > baselineMessageId &&
              parsePersistedToolActivity(message.content)?.id ===
                row.activities[0].id
          )));
    // Search the whole active turn, including groups before later text/tools.
    // The pinned media must not depend on which tool currently owns the stage.
    const activeBrowserActivities = rows.flatMap((row, index) =>
      row.kind === "toolRun" && isActiveToolRun(row, index)
        ? row.activities.filter(activity => activity.name === BROWSE_TOOL_NAME)
        : []
    );
    const pinnedBrowser =
      activeBrowserActivities.findLast(
        activity => activity.browserRecordingId
      ) ?? activeBrowserActivities.at(-1);
    const hasLiveRow = rows.some(row => row.kind !== "user" && row.live);
    const showTyping = agentIsWorking && !hasLiveRow;
    const typingLabel =
      rows.length === 0 || rows[rows.length - 1].kind === "user";
    // The newest reply, which carries the follow-up chips. Not necessarily
    // the last row: a preparing-next-turn activity run renders after it.
    let lastReplyIndex = -1;
    for (let index = 0; index < rows.length; index += 1)
      if (rows[index].kind === "reply") lastReplyIndex = index;
    const persistedToolRuns = visibleMessages.filter(message =>
      parsePersistedToolActivity(message.content)
    ).length;
    // The header names the conversation; "Nova" covers the brief moment
    // before the workspace query (or the chat row) has loaded.
    const currentChatTitle =
      computer.data?.chats.find(chat => chat.id === chatId)?.title ?? "Nova";
    // The workflow stage the conversation is in, shown as a header badge.
    const workflowBadge: Record<
      ChatWorkflowMode,
      { label: string; className: string; title: string }
    > = {
      chat: {
        label: "Chat",
        className: "border-foreground/[0.14] bg-muted/70 text-muted-foreground",
        title:
          "Chat mode - Nova answers and researches, then plans before it acts.",
      },
      plan: {
        label: "Planning",
        className: "border-primary/30 bg-primary/10 text-primary",
        title: "Planning mode - Nova is drafting a plan for your approval.",
      },
      build: {
        label: "Build",
        className:
          "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
        title: "Build mode - Nova is carrying out the approved plan.",
      },
    };
    const currentMode = chatWorkflowMode(persisted);
    const modeBadge = workflowBadge[currentMode];
    const approvalReady =
      currentMode === "plan" &&
      planApprovalState?.status === "ready" &&
      !agentIsWorking &&
      !composerBusy;
    const approvalInstruction = approvalInstructionsByChat[chatId] ?? "";
    const submitApproval = async (message: string) => {
      if (!chatId || planApprovalState?.status !== "ready" || !message.trim())
        return;
      const sent = await sendMessage(
        chatId,
        message.trim(),
        [],
        [],
        planApprovalState.revision
      );
      if (sent)
        setApprovalInstructionsByChat(previous => {
          const next = { ...previous };
          delete next[chatId];
          return next;
        });
    };
    return (
      <DashboardLayout>
        <section
          className="chat-editorial-shell relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden text-foreground"
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <div className="chat-editorial-orbit pointer-events-none absolute -right-40 -top-48 size-[34rem] rounded-full border border-primary/[0.12] dark:border-primary/[0.16]" />
          <div className="chat-editorial-orbit pointer-events-none absolute -bottom-72 -left-56 size-[32rem] rounded-full border border-foreground/[0.06] dark:border-white/[0.07]" />
          <header className="relative z-10 shrink-0 border-b border-foreground/[0.10] bg-background/75 backdrop-blur-xl dark:border-white/[0.10]">
            <div className="mx-auto flex min-h-[4.5rem] w-full max-w-[1120px] items-center gap-3 px-4 sm:px-7">
              <button
                onClick={() => setLocation("/app/chats")}
                className="grid size-9 shrink-0 place-items-center rounded-lg border border-foreground/[0.12] bg-card/70 text-muted-foreground transition hover:-translate-x-0.5 hover:border-primary/45 hover:text-foreground dark:border-white/[0.12]"
                aria-label="Back to chats"
              >
                <ArrowLeft className="size-4 rtl:-scale-x-100" />
              </button>
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <NovaLogo size={18} className="shrink-0" />
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="nova-display block truncate text-[24px] leading-tight sm:text-[26px]">
                      {currentChatTitle}
                    </span>
                    <span
                      title={modeBadge.title}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${modeBadge.className}`}
                    >
                      <span className="size-1.5 rounded-full bg-current opacity-70" />
                      {modeBadge.label}
                    </span>
                    <GoalBadge goal={chatGoal} />
                  </div>
                  {agentIsWorking && (
                    <span className="mt-0.5 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                      <span className="size-1.5 rounded-full bg-primary animate-pulse" />
                      Working…
                    </span>
                  )}
                  {settledWhileAway && !agentIsWorking && (
                    <span
                      data-testid="settled-while-away"
                      role="status"
                      className="mt-0.5 flex items-center gap-1.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                    >
                      <span className="size-1.5 rounded-full bg-emerald-500" />
                      Updated while you were away
                    </span>
                  )}
                </div>
              </div>
              <button
                onClick={() => setLocation("/app")}
                className="flex shrink-0 items-center gap-1.5 rounded-lg border border-foreground/[0.14] px-3.5 py-2 text-[12px] font-semibold text-foreground transition hover:border-primary hover:text-primary dark:border-white/[0.16]"
              >
                <MessageSquareText className="size-3.5" />
                New thread
              </button>
            </div>
          </header>

          <div className="relative z-10 flex min-h-0 flex-1 flex-col">
            {pinnedBrowser && (
              <aside
                data-testid="pinned-browser-session"
                aria-label="Active browser session"
                className="max-h-[40vh] shrink-0 overflow-y-auto border-b border-foreground/[0.10] bg-background px-4 py-2 sm:px-7"
              >
                <div className="mx-auto w-full max-w-md">
                  <PinnedBrowserSession
                    key={`${chatId}:${pinnedBrowser.id}`}
                    recordingId={pinnedBrowser.browserRecordingId}
                  />
                </div>
              </aside>
            )}
            <div
              data-testid="chat-transcript-viewport"
              ref={viewportRef}
              onScroll={handleViewportScroll}
              onWheel={markViewportGesture}
              onTouchMove={markViewportGesture}
              onKeyDown={markViewportGesture}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-7 sm:px-7 sm:py-10"
            >
              <div
                ref={contentRef}
                className={`mx-auto grid w-full max-w-[1120px] min-w-0 gap-10 lg:grid-cols-[minmax(0,1fr)_200px] lg:gap-10${
                  rows.length > 0 ? " mt-auto" : ""
                }`}
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 flex-col gap-6">
                    {savedMessages.isLoading && rows.length === 0 ? (
                      <div
                        role="status"
                        className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground"
                      >
                        <Loader2 className="size-4 animate-spin" aria-hidden />
                        <span>Opening the thread…</span>
                      </div>
                    ) : rows.length === 0 && !agentIsWorking ? (
                      <div className="chat-blank-state relative isolate overflow-hidden border border-foreground/[0.12] bg-card/75 px-6 py-12 shadow-[0_24px_80px_rgba(36,40,34,0.08)] sm:px-12 sm:py-16 dark:border-white/[0.10] dark:bg-white/[0.045] dark:shadow-[0_24px_80px_rgba(0,0,0,0.22)]">
                        <div className="pointer-events-none absolute -right-16 -top-16 size-48 rounded-full border border-primary/20" />
                        <div className="relative max-w-2xl">
                          <h1 className="max-w-2xl font-serif text-4xl font-medium leading-[0.98] tracking-[-0.045em] text-foreground sm:text-6xl">
                            How can I help?
                          </h1>
                          <p className="mt-6 max-w-lg text-sm leading-7 text-muted-foreground sm:text-base">
                            Ask about your files, hand off a task, or set
                            something up. Nova works inside this workspace and
                            can read, write, and run things for you.
                          </p>
                          <div className="mt-9 flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                setDraft(
                                  "Summarize what's in my workspace files"
                                )
                              }
                              className="rounded-full border border-foreground/[0.13] bg-card px-4 py-2 text-[13px] font-medium text-foreground transition hover:border-primary hover:text-primary dark:border-white/[0.12]"
                            >
                              Summarize my files
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setDraft(
                                  "Help me organize my files and folders"
                                )
                              }
                              className="rounded-full border border-foreground/[0.13] bg-card px-4 py-2 text-[13px] font-medium text-foreground transition hover:border-primary hover:text-primary dark:border-white/[0.12]"
                            >
                              Organize my folders
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setDraft("What can you do in this workspace?")
                              }
                              className="rounded-full border border-foreground/[0.13] bg-card px-4 py-2 text-[13px] font-medium text-foreground transition hover:border-primary hover:text-primary dark:border-white/[0.12]"
                            >
                              What can you do?
                            </button>
                            <button
                              type="button"
                              onClick={() => setDraft("/ultraplan ")}
                              className="rounded-full border border-foreground/[0.13] bg-card px-4 py-2 text-[13px] font-medium text-foreground transition hover:border-primary hover:text-primary dark:border-white/[0.12]"
                            >
                              Ultraplan a task
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      rows.map((row, index) => {
                        if (row.kind === "toolRun") {
                          // The turn's start (its user row's timestamp) dates
                          // a ledger-only run for its "Worked for …" label.
                          let turnStartedAtMs: number | null = null;
                          for (let back = index - 1; back >= 0; back -= 1) {
                            if (rows[back].kind === "user") {
                              turnStartedAtMs = toEpochMs(rows[back].createdAt);
                              break;
                            }
                          }
                          const durationSec = rowDurationSec(
                            row,
                            turnStartedAtMs,
                            runStartedAt,
                            runDurationSec,
                            // Span of every tool group on screen: the frozen
                            // duration applies only when this group contains
                            // them all (it is the whole watched run).
                            rows.reduce<{ first: number; last: number } | null>(
                              (span, candidate) => {
                                if (candidate.kind !== "toolRun") return span;
                                const candidateSpan = toolRunSpan(candidate);
                                if (!candidateSpan) return span;
                                return span === null
                                  ? candidateSpan
                                  : {
                                      first: Math.min(
                                        span.first,
                                        candidateSpan.first
                                      ),
                                      last: Math.max(
                                        span.last,
                                        candidateSpan.last
                                      ),
                                    };
                              },
                              null
                            )
                          );
                          return (
                            <div
                              key={"tools-" + row.activities[0].id}
                              className="chat-in flex w-full shrink-0"
                            >
                              <div className="ml-auto w-full min-w-0 max-w-[68ch]">
                                {row.live && novaLeadsRow(index) && (
                                  <p className="mb-1 ml-auto w-fit font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                                    Nova
                                  </p>
                                )}
                                <ToolRunView
                                  activities={row.activities}
                                  live={row.live}
                                  activeTurn={isActiveToolRun(row, index)}
                                  showBrowser={!isActiveToolRun(row, index)}
                                  durationSec={durationSec}
                                />
                              </div>
                            </div>
                          );
                        }
                        if (row.kind === "user") {
                          // The automatic-continuation turn the server
                          // persists when a segment ran out of time: the
                          // user never typed it, so it renders as a quiet
                          // resume divider - not as their orange bubble
                          // with copy/speak actions on system instructions.
                          if (isContinuationPrompt(row.content))
                            return (
                              <div
                                key={row.key}
                                data-testid="continuation-divider"
                                role="status"
                                className="chat-in flex w-full shrink-0 items-center gap-3 px-1"
                              >
                                <span className="h-px flex-1 bg-foreground/[0.10] dark:bg-white/[0.12]" />
                                <span className="flex shrink-0 items-center gap-1.5 text-[11px] font-semibold text-muted-foreground">
                                  <History className="size-3.5 text-primary" />
                                  Resuming automatically
                                </span>
                                <span className="h-px flex-1 bg-foreground/[0.10] dark:bg-white/[0.12]" />
                              </div>
                            );
                          return (
                            <div
                              key={row.key}
                              className="chat-in flex w-full shrink-0"
                            >
                              <div className="mr-auto flex min-w-0 max-w-[68ch] flex-col gap-1">
                                <div className="min-w-0 break-words text-[15px] leading-6 text-foreground">
                                  {row.content}
                                </div>
                                <div className="flex items-center gap-2">
                                  <TurnTimestamp
                                    createdAt={row.createdAt ?? null}
                                  />
                                  <div className="flex items-center gap-1.5">
                                    <SpeakMessageButton text={row.content} />
                                    <CopyMessageButton text={row.content} />
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        }
                        const isLast = rows.indexOf(row) === rows.length - 1;
                        const streaming = row.live && agentIsWorking && isLast;
                        const unavailable = isUnavailableReply(row.content);
                        return (
                          <div
                            key={row.key}
                            className="chat-in flex w-full shrink-0"
                          >
                            <div className="ml-auto min-w-0 max-w-[68ch]">
                              <div className="mb-2 ml-auto flex w-fit items-center gap-2">
                                {novaLeadsRow(index) && (
                                  <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                                    Nova
                                  </p>
                                )}
                                {streaming && (
                                  <span className="size-1 animate-pulse rounded-full bg-primary" />
                                )}
                              </div>
                              {unavailable ? (
                                <div
                                  data-testid="assistant-error"
                                  className="flex items-start gap-2 break-words border border-red-200 bg-red-50 px-4 py-3 text-sm leading-6 text-red-700 shadow-sm sm:px-5 dark:border-red-500/30 dark:bg-red-950/40 dark:text-red-300"
                                >
                                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                                  <div>
                                    <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-red-600 dark:text-red-400">
                                      Nova is offline
                                    </p>
                                    <span>
                                      Nova hit an unexpected error and could not
                                      finish this reply. Everything so far is
                                      saved - please try again shortly.
                                    </span>
                                  </div>
                                </div>
                              ) : (
                                <div className="text-[15.5px] leading-[1.72]">
                                  <div className="break-words text-foreground">
                                    <MarkdownText text={row.content} />
                                    {streaming && (
                                      <span className="stream-caret" />
                                    )}
                                  </div>
                                </div>
                              )}
                              {/* The web sources this reply gathered, folded
                                into a collapsible so the answer still reads
                                as an answer. */}
                              <MessageCitations citations={row.citations} />
                              {/* The sanitized error block never offers a copy:
                                its raw detail stays out of the DOM. */}
                              {!unavailable && (
                                <div className="mt-1.5 ml-auto flex w-fit gap-1.5">
                                  <SpeakMessageButton
                                    text={row.content}
                                    disabled={streaming}
                                  />
                                  <CopyMessageButton text={row.content} />
                                  {!row.live && row.messageId > 0 && (
                                    <RegenerateMessageButton
                                      disabled={agentIsWorking || streaming}
                                      pending={revertChat.isPending}
                                      onConfirm={() =>
                                        handleRegenerate(
                                          row.messageId,
                                          "assistant",
                                          row.content
                                        )
                                      }
                                    />
                                  )}
                                </div>
                              )}
                              {approvalReady && index === lastReplyIndex && (
                                <div
                                  data-testid="plan-approval-controls"
                                  className="mt-4 flex max-w-[68ch] flex-col gap-3 rounded-xl border border-primary/25 bg-primary/[0.04] p-4"
                                >
                                  <p className="text-sm font-medium text-foreground">
                                    Plan ready for your approval
                                  </p>
                                  <button
                                    type="button"
                                    disabled={!accessActive}
                                    onClick={() =>
                                      void submitApproval(
                                        "I approve the plan. Please implement it now."
                                      )
                                    }
                                    className="inline-flex w-fit items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
                                  >
                                    <Check className="size-4" /> Approve plan
                                  </button>
                                  <form
                                    onSubmit={event => {
                                      event.preventDefault();
                                      const instruction =
                                        approvalInstruction.trim();
                                      if (instruction)
                                        void submitApproval(
                                          `I approve the plan. Please implement it with these additional instructions: ${instruction}`
                                        );
                                    }}
                                    className="flex flex-col gap-2 sm:flex-row"
                                  >
                                    <Textarea
                                      value={approvalInstruction}
                                      onChange={event =>
                                        setApprovalInstructionsByChat(
                                          previous => ({
                                            ...previous,
                                            [chatId]: event.target.value,
                                          })
                                        )
                                      }
                                      placeholder="Add instructions before approving…"
                                      aria-label="Additional plan instructions"
                                      className="min-h-16 flex-1"
                                    />
                                    <Button
                                      type="submit"
                                      disabled={
                                        !accessActive ||
                                        !approvalInstruction.trim()
                                      }
                                      className="self-end sm:self-stretch"
                                    >
                                      Submit & approve
                                    </Button>
                                  </form>
                                </div>
                              )}
                              {/* Tappable next actions the newest reply offered:
                                one tap sends the suggestion as the user's
                                next message. Only the newest reply carries
                                them, and a settled one at that. */}
                              {index === lastReplyIndex &&
                                !row.live &&
                                followUpSuggestions.length > 0 && (
                                  <div
                                    data-testid="follow-up-suggestions"
                                    className="mt-3 flex flex-wrap gap-2"
                                  >
                                    {followUpSuggestions.map(suggestion => (
                                      <button
                                        key={suggestion}
                                        type="button"
                                        disabled={!accessActive}
                                        onClick={() =>
                                          void sendMessage(chatId, suggestion)
                                        }
                                        className="rounded-full border border-foreground/[0.13] bg-card px-4 py-2 text-start text-[13px] font-medium text-foreground transition hover:border-primary hover:text-primary disabled:opacity-50 disabled:hover:border-foreground/[0.13] disabled:hover:text-foreground dark:border-white/[0.15]"
                                      >
                                        {suggestion}
                                      </button>
                                    ))}
                                  </div>
                                )}
                            </div>
                          </div>
                        );
                      })
                    )}
                    {showTyping && (
                      <div className="chat-in flex w-full shrink-0">
                        <div className="ml-auto flex min-w-0 max-w-[68ch] items-center gap-2.5 px-1">
                          <WorkingAnimation size={24} />
                          {typingLabel && (
                            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                              Nova
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                    {streamError && !agentIsWorking && (
                      <div
                        data-testid="stream-error"
                        role="alert"
                        className="chat-in flex w-full shrink-0"
                      >
                        <div className="ml-auto min-w-0 max-w-[68ch]">
                          <div className="mb-2 ml-auto flex w-fit items-center gap-2">
                            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                              Nova
                            </p>
                          </div>
                          <div className="flex items-start gap-2 break-words border border-red-200 bg-red-50 px-4 py-3 text-sm leading-6 text-red-700 shadow-sm sm:px-5 dark:border-red-500/30 dark:bg-red-950/40 dark:text-red-300">
                            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                            <div>
                              <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-red-600 dark:text-red-400">
                                {streamError.kind === "reload"
                                  ? "Reply is still loading"
                                  : "Could not send"}
                              </p>
                              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-5">
                                {streamError.message}
                              </pre>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <aside className="hidden lg:block">
                  <div className="sticky top-5 border-s border-foreground/[0.12] ps-5 dark:border-white/[0.14]">
                    <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
                      In this thread
                    </p>
                    <div className="mt-1 divide-y divide-foreground/[0.08] text-xs dark:divide-white/[0.08]">
                      <div className="flex items-center justify-between py-3">
                        <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                          Messages
                        </span>
                        <span className="text-[13px] font-semibold text-foreground">
                          {visibleMessages.length}
                        </span>
                      </div>
                      <div className="flex items-center justify-between py-3">
                        <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                          Tool runs
                        </span>
                        <span className="text-[13px] font-semibold text-foreground">
                          {persistedToolRuns + liveActivities.length}
                        </span>
                      </div>
                    </div>
                  </div>
                </aside>
              </div>
            </div>
            {showScrollToBottom && (
              <button
                type="button"
                data-testid="scroll-to-bottom"
                aria-label="Scroll to bottom"
                title="Scroll to bottom"
                onClick={scrollToBottom}
                className="absolute bottom-4 end-4 z-20 grid size-10 place-items-center rounded-full border border-foreground/15 bg-card/95 text-foreground shadow-lg backdrop-blur transition hover:border-primary/50 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowDown className="size-4" aria-hidden="true" />
              </button>
            )}
            {debugMode && (
              <div
                data-testid="scroll-debug"
                className="absolute bottom-16 start-4 z-30 max-w-[min(92vw,540px)] rounded-lg border border-foreground/20 bg-background/95 p-2 font-mono text-[9px] leading-4 text-foreground shadow-xl"
              >
                <p className="mb-1 font-bold">
                  SCROLL DEBUG — remove ?scrollDebug=1 to hide
                </p>
                {debugEntries.length === 0 ? (
                  <p>waiting for scroll activity…</p>
                ) : (
                  debugEntries.map((entry, index) => (
                    <p key={index}>
                      <span className="opacity-60">{entry.time}</span>{" "}
                      {entry.kind} {entry.detail}
                    </p>
                  ))
                )}
              </div>
            )}
          </div>

          {!accessActive && (
            <div className="mx-auto w-full max-w-[1120px] px-4 pt-4 sm:px-7">
              <TrialEndedNotice />
            </div>
          )}
          {disposableEmail && (
            <div className="mx-auto w-full max-w-[1120px] px-4 pt-4 sm:px-7">
              <DisposableAccountNotice />
            </div>
          )}

          <form
            onSubmit={event => {
              // The trial lock is also enforced here: Enter-to-send and any
              // other submit path must not slip past the disabled button.
              if (accessActive) submit(event);
            }}
            className="chat-editorial-composer relative z-10 shrink-0 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4 sm:px-7 sm:pb-[max(1.25rem,env(safe-area-inset-bottom))]"
          >
            <div className="relative mx-auto w-full max-w-[1120px]">
              {/* Anchored to this composer wrapper, so the menu floats above
                  the input rather than over the conversation. */}
              <SlashCommandMenu
                commands={slashMatches}
                activeIndex={activeSlashIndex}
                onSelect={pickSlashCommand}
                onActiveIndexChange={setSlashActiveIndex}
              />
              <div className="rounded-2xl border border-foreground/[0.12] bg-card p-3 shadow-[0_14px_45px_rgba(36,40,34,0.10)] transition focus-within:border-primary/55 focus-within:ring-4 focus-within:ring-primary/10 sm:p-4 dark:border-white/[0.14] dark:bg-white/[0.06] dark:shadow-[0_14px_45px_rgba(0,0,0,0.25)]">
                {queueNotice && (
                  <div
                    data-testid="queue-notice"
                    role="status"
                    className="mb-2 border-s-2 border-primary bg-primary/[0.06] px-3 py-2 text-xs font-semibold text-foreground"
                  >
                    {queueNotice}
                  </div>
                )}
                {priorityNotice && (
                  <div
                    data-testid="priority-notice"
                    role="status"
                    className="mb-2 border-s-2 border-emerald-500 bg-emerald-500/[0.08] px-3 py-2 text-xs font-semibold text-foreground"
                  >
                    {priorityNotice}
                  </div>
                )}
                <div className="flex items-center justify-between gap-2 pb-1.5">
                  {chatId ? <ModelSelector chatId={chatId} /> : <span />}
                  <span className="hidden font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-foreground sm:inline">
                    Enter to send · / for commands
                  </span>
                </div>
                <AttachmentTray
                  attachments={composerAttachments}
                  onRemove={id =>
                    setComposerAttachments(previous =>
                      previous.filter(attachment => attachment.id !== id)
                    )
                  }
                />
                <input
                  ref={composerImageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  hidden
                  onChange={event => {
                    const files = event.target.files;
                    if (files?.length)
                      void addChatAttachments(
                        setComposerAttachments,
                        composerAttachments,
                        files
                      );
                    event.target.value = "";
                  }}
                />
                <div className="flex items-end gap-2">
                  {pendingEnvVarRequest ? (
                    <div className="flex min-w-0 flex-1 items-end">
                      <EnvVarRequestComposer
                        key={pendingEnvVarRequest.id}
                        request={pendingEnvVarRequest}
                        remaining={pendingEnvVarRequests.length - 1}
                        busy={fulfillingEnvVarRequest}
                        onSubmit={value =>
                          fulfillEnvVarRequest(pendingEnvVarRequest, value)
                        }
                        onDismiss={() =>
                          dismissEnvVarRequest(pendingEnvVarRequest)
                        }
                      />
                    </div>
                  ) : (
                    <>
                      {!composerBusy && (
                        <button
                          type="button"
                          onClick={() => composerImageInputRef.current?.click()}
                          disabled={preparingAttachments}
                          aria-label="Attach images"
                          className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50 dark:hover:bg-white/[0.08]"
                        >
                          <ImagePlus className="size-4" />
                        </button>
                      )}
                      <Textarea
                        ref={composerRef}
                        value={draft}
                        onChange={event => setDraft(event.target.value)}
                        onKeyDown={handleComposerKeyDown}
                        onBlur={() => setSlashMenuDismissed(true)}
                        role="combobox"
                        aria-expanded={slashMenuOpen}
                        aria-controls={
                          slashMenuOpen ? SLASH_MENU_ID : undefined
                        }
                        aria-activedescendant={
                          slashMenuOpen
                            ? `${SLASH_MENU_ID}-option-${activeSlashIndex}`
                            : undefined
                        }
                        aria-autocomplete="list"
                        onPaste={event => {
                          const files = Array.from(
                            event.clipboardData?.files ?? []
                          ).filter(file => file.type.startsWith("image/"));
                          if (!files.length) return;
                          event.preventDefault();
                          void addChatAttachments(
                            setComposerAttachments,
                            composerAttachments,
                            files
                          );
                        }}
                        placeholder="Message Nova"
                        rows={1}
                        className="max-h-28 min-h-10 min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-0 py-1.5 text-[16px] leading-6 placeholder:text-muted-foreground focus-visible:ring-0 sm:text-[15px]"
                      />
                      {composerBusy ? (
                        <button
                          type="submit"
                          aria-label={
                            canStopRun ? "Stop Nova" : "Nova is starting"
                          }
                          title={
                            canStopRun
                              ? undefined
                              : "Stop is available once Nova starts working"
                          }
                          disabled={!canStopRun}
                          className="grid size-9 shrink-0 place-items-center rounded-full bg-red-600 text-white transition hover:-translate-y-0.5 hover:bg-red-500"
                        >
                          <Square className="size-4 fill-current" />
                        </button>
                      ) : (
                        <button
                          type="submit"
                          disabled={!canSendComposer || !accessActive}
                          aria-label="Send message"
                          className={
                            canSendComposer
                              ? "grid size-9 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition hover:-translate-y-0.5"
                              : "grid size-9 shrink-0 place-items-center rounded-full bg-foreground/[0.07] text-muted-foreground transition dark:bg-white/[0.08]"
                          }
                        >
                          <ArrowUp className="size-4" />
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
              <p className="mt-2 hidden text-center text-[10px] font-medium text-muted-foreground sm:block">
                <CornerDownLeft className="me-1 inline size-3" />
                Shift+Enter for a new line
              </p>
            </div>
          </form>
          {draggingFiles && (
            <div
              data-testid="chat-drop-overlay"
              className="pointer-events-none absolute inset-0 z-30 grid place-items-center bg-background/55 p-4 backdrop-blur-[3px]"
            >
              <div className="flex items-center gap-2.5 rounded-xl border-2 border-dashed border-primary bg-card/95 px-6 py-4 text-sm font-bold text-foreground shadow-[0_18px_50px_rgba(36,40,34,0.18)] dark:bg-white/[0.08]">
                <Paperclip className="size-4 text-primary" />
                Drop files to attach them for Nova
              </div>
            </div>
          )}
        </section>
      </DashboardLayout>
    );
  }

  /** The overview's task prompt. The model + effort selectors are real: they
   * choose the conversation the task starts on and ride into `chats.create`
   * with it (effort offers vary per model - see PromptModelControls). The
   * personality picker and the gear (settings) are the remaining
   * inline affordances on the card. */

  // `createChat`, `subscription`, `selectedModelId`, `selectedEffortId` and
  // `startingSession` are declared at the top of the component (before the
  // early returns) so the hook count stays stable across the overview -> chat
  // navigation; only the derived values live here.
  // Client-safe catalogue only: gateway upstream ids never ship in the bundle.
  const chatModels = PUBLIC_CHAT_MODELS;
  const handlePromptModelChange = (modelId: string) => {
    setSelectedModelId(modelId);
    // Re-clamp against the catalogue in use, so a level the newly selected
    // model does not offer (e.g. medium on Nova Plus) falls
    // back to auto instead of travelling into the new chat.
    const offered = effortOptionsForModel(
      chatModels.find(model => model.id === modelId)
    );
    setSelectedEffortId(previous =>
      offered.includes(previous) ? previous : "auto"
    );
  };
  const taskText = draft.trim();
  const canStartSession =
    accessActive &&
    (taskText.length > 0 || composerAttachments.length > 0) &&
    !preparingAttachments &&
    !createChat.isPending &&
    !startingSession;

  /**
   * "Start a session": open a fresh conversation carrying the task (and any
   * attached images/files) and hand it to Nova. The chat title starts as the
   * task itself; the server auto-renames the thread once the first run
   * settles, exactly like a chat started from the composer.
   */
  const startSession = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canStartSession) return;
    const images = composerAttachments.flatMap(attachment =>
      attachment.kind === "image" ? [attachment.dataUri] : []
    );
    const files = composerAttachments.flatMap(attachment =>
      attachment.kind === "file"
        ? [
            {
              name: attachment.name,
              mimeType: attachment.mimeType,
              dataUri: attachment.dataUri,
            },
          ]
        : []
    );
    const content =
      taskText ||
      (composerAttachments.length === 1
        ? `Uploaded ${composerAttachments[0].name}`
        : `Uploaded ${composerAttachments.length} attachments`);
    setStartingSession(true);
    try {
      const chat = await createChat.mutateAsync({
        model: selectedModelId,
        effort: selectedEffortId,
      });
      // The prompt now belongs to the new conversation. Clear the composer
      // before awaiting the stream so it cannot linger there during the run.
      setDraft("");
      setComposerAttachments([]);
      setLocation(`/app?chatId=${chat.id}`);
      await sendMessage(chat.id, content, images, files);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Nova could not start that conversation."
      );
    } finally {
      setStartingSession(false);
    }
  };

  /** Concrete prompts a first-time visitor can tap to dive straight into the
      agent's "aha" moment, rather than staring at a blank box. */
  const starterSuggestions: readonly string[] = Object.freeze([
    "Summarize a topic and write it as a report",
    "Review the files in my workspace and summarize them",
    "Schedule a daily recap of my tasks at 9 AM",
    "Research a question and save the answer as a file",
  ]);

  // The job the first-run flow captured, offered back as the primary starter:
  // the fastest path to value is the user's own words, not a generic chip.
  // Hidden once any chat exists - by then the user has found their own way in.
  const capturedFirstJob =
    computer.data &&
    !computer.isLoading &&
    (computer.data.chats?.length ?? 0) === 0
      ? onboardingState.data?.firstJob?.trim() || undefined
      : undefined;

  return (
    <DashboardLayout>
      <div className="nova-prompt-shell chat-editorial-shell relative flex min-h-full flex-col items-center justify-center px-4 py-12 sm:px-7">
        <h1 className="max-w-2xl text-center font-serif text-[clamp(2rem,4.5vw,3.25rem)] font-medium leading-[1.05] tracking-[-0.03em] text-muted-foreground">
          What do you need done?
        </h1>

        {!accessActive && <TrialEndedNotice />}
        {disposableEmail && <DisposableAccountNotice />}

        <form
          className="rise-in mt-8 w-full max-w-2xl rounded-2xl border border-foreground/[0.14] bg-card p-4 shadow-[0_14px_45px_rgba(36,40,34,0.10)] focus-within:border-primary/50 focus-within:ring-4 focus-within:ring-primary/10 dark:border-white/[0.12] dark:bg-white/[0.06] dark:shadow-[0_14px_45px_rgba(0,0,0,0.25)]"
          onSubmit={startSession}
        >
          <textarea
            ref={composerRef}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void startSession(event);
              }
            }}
            placeholder="Describe a task to start a conversation..."
            aria-label="Describe a task to start a conversation"
            autoFocus
            rows={3}
            className="w-full resize-none bg-transparent text-base leading-6 text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
          />
          <AttachmentTray
            attachments={composerAttachments}
            onRemove={id =>
              setComposerAttachments(previous =>
                previous.filter(attachment => attachment.id !== id)
              )
            }
          />
          <div className="mt-3 flex items-center gap-4">
            <PromptModelControls
              models={chatModels}
              // The effective plan drives the model lock: Pro access (a paid
              // plan or a console-operator role) reads paid, an active Plus
              // plan reads plus (it unlocks the Plus-tier models only).
              plan={
                subscription.data?.proAccess
                  ? "paid"
                  : (subscription.data?.plan ?? "free")
              }
              selectedModelId={selectedModelId}
              selectedEffortId={selectedEffortId}
              onModelChange={handlePromptModelChange}
              onEffortChange={setSelectedEffortId}
              disabled={startingSession || createChat.isPending}
            />
            <button
              type="submit"
              disabled={!canStartSession}
              aria-label="Start a session"
              className="ml-auto grid size-10 shrink-0 place-items-center rounded-full bg-foreground text-background shadow-sm transition enabled:hover:-translate-y-0.5 enabled:hover:shadow-md disabled:bg-foreground/[0.15] disabled:text-muted-foreground dark:bg-white dark:text-black"
            >
              {startingSession || createChat.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <ArrowUp className="size-4.5" />
              )}
            </button>
          </div>
        </form>

        {/* Starter suggestions: a blank prompt screen is the main reason
            first-time visitors bounce. A single tap lets them dive straight into
            the agent's "aha" moment instead of staring at an empty box. */}
        {capturedFirstJob && (
          <div className="rise-in-delay-2 mt-4 w-full max-w-2xl">
            <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-primary">
              {t("onboarding.yourJob")}
            </p>
            <button
              type="button"
              onClick={() => {
                setDraft(capturedFirstJob);
                composerRef.current?.focus();
              }}
              className="mt-2 w-full border border-primary/50 bg-primary/[0.08] px-4 py-3 text-start text-sm font-semibold text-foreground shadow-[0_8px_24px_rgba(36,40,34,0.06)] transition hover:-translate-y-0.5 hover:border-primary hover:bg-primary/[0.12] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {capturedFirstJob}
            </button>
          </div>
        )}
        <div className="rise-in-delay-2 mt-4 flex w-full max-w-2xl flex-wrap gap-2">
          {starterSuggestions.map(suggestion => (
            <button
              key={suggestion}
              type="button"
              onClick={() => {
                setDraft(suggestion);
                composerRef.current?.focus();
              }}
              className="border border-primary/35 bg-primary/[0.06] px-3.5 py-2 text-start text-xs font-semibold text-foreground transition hover:-translate-y-0.5 hover:border-primary/60 hover:bg-primary/[0.12]"
            >
              {suggestion}
            </button>
          ))}
        </div>

        <div className="rise-in-delay-2 mt-4 flex w-full max-w-2xl items-center justify-between gap-3">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => composerImageInputRef.current?.click()}
              disabled={preparingAttachments}
              aria-label="Attach images"
              className="text-muted-foreground transition hover:text-foreground disabled:opacity-50"
            >
              <Paperclip className="size-4.5" />
            </button>
            <PersonalitySelector />
          </div>
          <button
            type="button"
            onClick={() => setLocation("/app/settings")}
            aria-label="Workspace settings"
            className="text-muted-foreground transition hover:text-foreground"
          >
            <Settings2 className="size-4.5" />
          </button>
        </div>

        {/* Getting-started checklist: the persistent spine after the first-run
            flow. Items complete on real workspace events, so the card fills
            itself in as the user works and disappears when everything is done. */}
        <GettingStartedChecklist
          onFocusComposer={() => composerRef.current?.focus()}
        />

        <input
          ref={composerImageInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          hidden
          onChange={event => {
            const files = event.target.files;
            if (files?.length)
              void addChatAttachments(
                setComposerAttachments,
                composerAttachments,
                files
              );
            event.target.value = "";
          }}
        />
      </div>
    </DashboardLayout>
  );
}
