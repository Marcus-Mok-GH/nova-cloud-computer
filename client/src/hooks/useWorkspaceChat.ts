/**
 * The chat runtime behind the Workspace screen: composer state, the message
 * ledger poll, the run-status poll, the SSE send stream, stop/revert/
 * regenerate, the one-shot kickoff intents, and the effects that reset or
 * abort them when the reader moves between conversations. Extracted from the
 * Workspace component so the screen file is presentation (row layout, badges,
 * JSX) and this file is behavior - each can be read without the other.
 */
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { useAuth } from "@/_core/hooks/useAuth";

type StreamError = {
  kind: "send" | "reload";
  message: string;
};
import { getNeonAccessToken } from "@/lib/neonAuth";
import {
  collectChatImageAttachments,
  isSupportedChatImage,
  MAX_CHAT_IMAGE_ATTACHMENTS,
  type ChatImageAttachment,
} from "@/lib/imageAttachments";
import {
  collectChatFileAttachments,
  queueComposerAttachments,
  MAX_CHAT_FILE_ATTACHMENTS,
  type ChatComposerAttachment,
  type ChatFileAttachment,
  type ChatFileUpload,
} from "@/lib/fileAttachments";
import { consumeChatAway, markChatAway } from "@/lib/awayChats";
import { getSharedLocationLabel } from "@/lib/locationLabel";
import { canStopChatWork, messagesIntervalMs, runStatusIntervalMs } from "@/lib/chatPolling";
import {
  EMPTY_CHAT_LEDGER,
  isInitialChatLoading,
  keepChatLedgerSlice,
  mergeChatLedger,
  type ChatLedgerState,
} from "@/lib/chatLedger";
import { stopAllSpeech } from "@/lib/speech";
import {
  appendLiveTextDelta,
  isInternalChatMessage,
  pendingUserContentForChat,
  upsertLiveToolEvent,
  type LiveChatEvent,
  type PendingUserMessage,
  type PersistedChatMessage,
  type ToolActivity,
} from "@/lib/chatMessages";
import { decideComposerSubmit } from "@/lib/composerSubmit";
import React, { FormEvent, useEffect, useRef, useState } from "react";

/** Opening message for the guided personalisation session launched from Settings. */
const PERSONALISATION_KICKOFF =
  "Let's set up my personalisation. Ask me one question at a time about how I work and how I want you to work with me, wait for each answer, then save what you learn with set_personalisation and turn personalisation mode on.";

/** How often a "still working, so not sent" notice may repeat per user. */
const BLOCKED_SEND_NOTICE_COOLDOWN_MS = 5_000;

/**
 * Opening message for a freshly created team chat (launched from the Agents
 * page's team builder): the roster starts in plan mode - split the shared
 * goal into assigned tasks and wait for approval before executing.
 */
export const teamPlanKickoff = (goal: string): string => {
  const trimmed = goal.trim();
  return [
    trimmed
      ? `The team's shared goal: ${trimmed}.`
      : "Begin the team's shared goal.",
    "Start in plan mode: review the goal and the roster's roles, break the goal into concrete tasks, and assign each task to the teammate best placed to do it. Present the plan for my approval before executing any task - once I approve, execute the assigned tasks in turn order until the goal is done.",
  ].join(" ");
};

/**
 * The pieces of the workspace query this hook reads (the team-kickoff intent
 * looks up the chat's shared goal). Typed structurally so the hook does not
 * depend on the query's full generated type.
 */
type WorkspaceQuery = {
  data: { chats?: Array<{ id: string; teamGoal?: string | null }> } | undefined;
  isLoading: boolean;
  isError: boolean;
};
type WorkspaceUtils = ReturnType<typeof trpc.useUtils>;

export function useWorkspaceChat({
  chatId,
  utils,
  computer,
}: {
  /** The conversation on screen (from the URL); undefined on the home view. */
  chatId: string | undefined;
  utils: WorkspaceUtils;
  /** The workspace query, read by the team-kickoff intent. */
  computer: WorkspaceQuery;
}) {
  // The signed-in account, used only to scope this device's location cache:
  // a label cached for a previous account must never be sent from here.
  const { user } = useAuth();
  const [draft, setDraft] = useState("");
  const [pendingUserMessage, setPendingUserMessage] =
    useState<PendingUserMessage | null>(null);
  const pendingUserContent = pendingUserContentForChat(pendingUserMessage, chatId);
  const [liveEvents, setLiveEvents] = useState<LiveChatEvent[]>([]);
  const [streamError, setStreamError] = useState<StreamError | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  // Peak hours defer the turn: the server answers with a queue position and
  // this notice stays up until the deferred run actually starts.
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [serverAcceptedTurn, setServerAcceptedTurn] = useState(false);
  const [priorityNotice, setPriorityNotice] = useState<string | null>(null);
  const [baselineMessageId, setBaselineMessageId] = useState(0);
  // Wall-clock span of the run this browser is watching: stamped when work
  // begins and frozen when it settles, so the finished tool stage can read
  // "Worked for N mins and N secs". The start stamp stays on record after
  // the freeze (until the next run or a chat change) so the settled ledger
  // row for that same run can be matched to its duration.
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [runDurationSec, setRunDurationSec] = useState<number | null>(null);
  // While a stop is being carried out, the ledger is held at the rows the
  // reader could already see: rows the server persists as it winds the run
  // down must not make the transcript grow after the button was pressed.
  const [stopLedgerCutoffId, setStopLedgerCutoffId] = useState(0);
  // Briefly set when the reader opens a chat whose turn ran on while they were
  // elsewhere, so the finished reply is not silently waiting on screen.
  const [settledWhileAway, setSettledWhileAway] = useState(false);
  // The conversation currently on screen, kept in a ref so an in-flight stream
  // can tell whether its chat is still the one being viewed. A reader that
  // navigates to another chat mid-run must not have the previous chat's live
  // text, tool rows, or queue notices written into the state it renders.
  // Mirror of runStartedAt for the stream settle path, which runs outside
  // React's render cycle and must not read a stale closure.
  const runStartedAtRef = useRef<number | null>(null);
  // Mirror of queueNotice for the same settle path: a queued turn's stream
  // closes at admission, and the freeze must know the notice is still up.
  const queueNoticeRef = useRef<string | null>(null);
  const viewedChatIdRef = useRef<string | undefined>(chatId);
  viewedChatIdRef.current = chatId;
  runStartedAtRef.current = runStartedAt;
  queueNoticeRef.current = queueNotice;
  // The in-flight stream's abort handle, and the chat that owns it, so leaving
  // that chat can stop the reader from receiving a turn it no longer shows.
  const streamAbortRef = useRef<AbortController | null>(null);
  const streamOwnerChatIdRef = useRef<string | undefined>(undefined);
  const streamAttemptRef = useRef(0);
  // Set the moment Stop is pressed. Deltas that arrive while the server winds
  // the run down are dropped, so the view stops growing the instant the button
  // is hit instead of when the cancel round-trip finally lands.
  const stopRequestedRef = useRef(false);
  // Throttles the "a send was blocked while Nova was working" notice so rapid
  // Enter presses don't stack toasts.
  const lastBlockedSendNoticeAtRef = useRef(0);
  // Mirrors the chat viewport's "user scrolled up" flag: sendMessage clears it
  // so the next turn scrolls to the bottom again. It lives here because the
  // send path resets it; the scroll listeners that read it stay in the view.
  const userScrolledUpRef = useRef(false);
  // One-shot flag set by Settings' "Start guided setup" button; the effect
  // below turns it into the opening message of a personalisation session.
  const personaliseIntent =
    typeof window === "undefined"
      ? false
      : new URLSearchParams(window.location.search).get("personalise") === "1";
  const personaliseStartedRef = useRef(false);
  // One-shot flag set by the Agents page's team builder; the effect below
  // turns it into the team's plan-mode kickoff message.
  const teamStartIntent =
    typeof window === "undefined"
      ? false
      : new URLSearchParams(window.location.search).get("teamstart") === "1";
  const teamKickoffSentRef = useRef(false);
  const [composerAttachments, setComposerAttachments] = useState<
    ChatComposerAttachment[]
  >([]);
  const [preparingAttachments, setPreparingAttachments] = useState(false);
  const composerImageInputRef = useRef<HTMLInputElement>(null);

  // Routes dropped/pasted/picked files to the right encoder - images are
  // downscaled for vision, other files encoded as data-URI uploads - then
  // queues what fits the per-message budget.
  const addChatAttachments = async (
    setter: React.Dispatch<React.SetStateAction<ChatComposerAttachment[]>>,
    current: ChatComposerAttachment[],
    files: Iterable<File>
  ) => {
    setPreparingAttachments(true);
    try {
      const picked = Array.from(files);
      const imageFiles = picked.filter(isSupportedChatImage);
      const otherFiles = picked.filter(file => !isSupportedChatImage(file));
      const imageResult: {
        attachments: ChatImageAttachment[];
        error?: string;
      } = imageFiles.length
        ? await collectChatImageAttachments(imageFiles)
        : { attachments: [] };
      const fileResult: { attachments: ChatFileAttachment[]; error?: string } =
        otherFiles.length
          ? await collectChatFileAttachments(otherFiles)
          : { attachments: [] };
      for (const error of [imageResult.error, fileResult.error])
        if (error) toast.error(error);
      const prepared: ChatComposerAttachment[] = [
        ...imageResult.attachments,
        ...fileResult.attachments,
      ];
      if (!prepared.length) return;
      const { accepted, overflow } = queueComposerAttachments(
        current,
        prepared
      );
      if (overflow > 0)
        toast.error(
          `Attach at most ${MAX_CHAT_IMAGE_ATTACHMENTS} images and ${MAX_CHAT_FILE_ATTACHMENTS} files within the size limit.`
        );
      if (accepted.length) setter([...current, ...accepted]);
    } finally {
      setPreparingAttachments(false);
    }
  };

  // Opening a different conversation must not carry over the previous one's
  // turn state. The submission baseline in particular belongs to the thread it
  // was taken in: leaving it set while viewing another chat misclassifies that
  // chat's settled history as the current turn, and its rows are laid out as a
  // live transcript instead of in place.
  useEffect(() => {
    stopAllSpeech();
    // A first send from the overview navigates to its newly created chat while
    // this hook owns the stream. Do not reset that just-submitted turn as if it
    // were stale state from the previous conversation.
    const streamBelongsToOpenedChat =
      Boolean(streamAbortRef.current) && streamOwnerChatIdRef.current === chatId;
    if (!streamBelongsToOpenedChat) {
      setRunStartedAt(null);
      setRunDurationSec(null);
      stopRequestedRef.current = false;
      setStopLedgerCutoffId(0);
      setComposerAttachments([]);
      setBaselineMessageId(0);
      setPendingUserMessage(null);
      setLiveEvents([]);
      setIsStreaming(false);
      setStreamError(null);
      setQueueNotice(null);
      setPriorityNotice(null);
      setServerAcceptedTurn(false);
    }
    // Away status belongs to the chat being left, even when the destination
    // chat owns a stream whose turn state must be preserved.
    setSettledWhileAway(false);
    // A stream still running for the chat we just left feeds only that view;
    // abort it so it stops holding a connection open. The run itself continues
    // on the server and its rows are already being persisted to the ledger.
    if (streamAbortRef.current && streamOwnerChatIdRef.current !== chatId) {
      markChatAway(streamOwnerChatIdRef.current);
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
  }, [chatId]);

  // Returning to a chat whose stream we cut short refetches its ledger right
  // away, so a turn that settled while the reader was away shows up without
  // waiting for the next poll (or a manual reload).
  useEffect(() => {
    if (chatId && consumeChatAway(chatId)) {
      setSettledWhileAway(true);
      void utils.chats.messages.invalidate({ chatId });
    }
  }, [chatId, utils]);

  // The "updated while you were away" pill is a glance, not a state: it fades
  // out on its own so it never becomes chrome the reader has to dismiss.
  useEffect(() => {
    if (!settledWhileAway) return;
    const timer = setTimeout(() => setSettledWhileAway(false), 8000);
    return () => clearTimeout(timer);
  }, [settledWhileAway]);

  // Leaving the workspace screen aborts any stream still in flight; as above,
  // the server completes the run and the ledger keeps its result.
  useEffect(
    () => () => {
      stopAllSpeech();
      // Leaving the screen counts as leaving the chat: mark its turn so the
      // chat list can flag it, then drop the connection.
      if (streamAbortRef.current) markChatAway(streamOwnerChatIdRef.current);
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
    },
    []
  );

  const canSendComposer =
    Boolean(draft.trim() || composerAttachments.length) &&
    !preparingAttachments;
  // The backend ledger is the source of truth for active work. This keeps the
  // status visible after a refresh and for runs started from Telegram or a
  // continuation segment, where this browser does not own the fetch stream.
  // A live run polls every few seconds - the reply itself arrives over the
  // fetch stream, so the poll only has to notice the run ending (and the stop
  // button flips as soon as it does; pressing stop also refetches immediately).
  // An idle open conversation falls back to a slow cadence so a tab left open
  // is not a steady stream of queries.
  const runStatus = trpc.chats.runStatus.useQuery(
    { chatId: chatId ?? "" },
    {
      enabled: Boolean(chatId),
      retry: false,
      // Live channel state must be re-read on every mount: a run may have
      // started from Telegram (or another device) while this route was
      // unmounted, and serving the cached inactive status would keep the
      // 30-second window's stale cadence instead of noticing the run.
      staleTime: 0,
      refetchOnWindowFocus: true,
      refetchInterval: query => {
        if (!chatId) return false;
        // A turn can finish while this tab is in the background. Keep a slow
        // background poll so the tab badge can settle; foreground cadence is
        // unchanged.
        if (
          typeof document !== "undefined" &&
          document.visibilityState === "hidden"
        )
          return 20_000;
        return runStatusIntervalMs({
          active: Boolean(query.state.data?.active),
          // A queued turn has no live run row yet; keep polling fast while
          // its notice is up, or the worker can finish between slow polls
          // and the reply waits for a manual refresh.
          queued: Boolean(queueNotice),
          streaming: isStreaming,
        });
      },
      refetchIntervalInBackground: true,
    }
  );
  // The ledger poll is a fallback, not the delivery path: text, tool lines and
  // thinking blocks arrive live over the fetch stream this browser owns, and a
  // run's final rows are refetched when the stream closes. So it polls at a
  // relaxed cadence while work is in flight - enough to pick up rows written by
  // another channel (e.g. Telegram) - and slowly when the chat is idle.
  //
  // It also reads incrementally. The first fetch carries no cursor and returns
  // the whole conversation; every later fetch asks only for rows after the
  // newest id already on screen. Re-sending the full transcript on every poll
  // was this project's dominant database egress, so a poll now costs only the
  // rows that actually changed.
  const [ledger, setLedger] =
    useState<ChatLedgerState>(EMPTY_CHAT_LEDGER);
  const appliedLedgerPayloadRef = useRef<PersistedChatMessage[] | null>(null);
  // A cursor belongs to the conversation it was read from: opening a different
  // chat sends no cursor at all, so the request is the full history again
  // rather than the previous chat's tail.
  const ledgerCursor =
    chatId && ledger.chatId === chatId ? ledger.cursor : undefined;
  const ledgerQuery = trpc.chats.messages.useQuery(
    { chatId: chatId ?? "", afterId: ledgerCursor },
    {
      enabled: Boolean(chatId),
      retry: false,
      // Fresh on every mount for the same reason as runStatus above: rows
      // written by another channel while the route was unmounted must be
      // picked up immediately, not after the idle poll cadence fires.
      staleTime: 0,
      // The cursor is part of the query key, so every batch of new rows
      // (frequent while an agent run is writing) swaps in a fresh query
      // with no cache of its own. Keeping the previous slice as placeholder
      // data stops that swap from reading as a brand-new load and blanking
      // the transcript; the guard inside keepChatLedgerSlice makes sure a
      // different chat never inherits this chat's rows.
      placeholderData: previousData =>
        keepChatLedgerSlice(previousData, ledger, chatId),
      refetchOnWindowFocus: true,
      refetchInterval: Boolean(chatId)
        ? messagesIntervalMs({
            active: Boolean(runStatus.data?.active),
            streaming: isStreaming,
            // A queued turn persists in the ledger poll until its run is seen,
            // so the reply is picked up within seconds instead of waiting out
            // the idle cadence.
            queued: Boolean(queueNotice),
          })
        : false,
      refetchIntervalInBackground: false,
    }
  );
  useEffect(() => {
    const rows = ledgerQuery.data;
    // Placeholder data is the previous query's slice shown while the next
    // one loads — never new information, so never merge it. (The identity
    // check below usually dedupes it, but a revert resets that guard.)
    if (!chatId || !rows || ledgerQuery.isPlaceholderData) return;
    if (appliedLedgerPayloadRef.current === rows) return;
    appliedLedgerPayloadRef.current = rows;
    setLedger(current => mergeChatLedger(current, rows, chatId));
  }, [chatId, ledgerQuery.data]);
  const hasChatLedgerRows =
    ledger.chatId === chatId && ledger.rows.length > 0;
  const savedMessages = {
    ...ledgerQuery,
    // `isLoading` is only the initial load. The raw query flag flips back
    // on whenever the cursor-advancing key changes mid-run; with rows
    // already held (or any payload returned) that is a background refresh
    // and the transcript must stay put instead of swapping to a loader.
    isLoading: isInitialChatLoading({
      isLoading: ledgerQuery.isLoading,
      hasLedgerRows: hasChatLedgerRows,
      hasQueryData: ledgerQuery.data !== undefined,
    }),
    // Before the first payload has been merged (a loading chat, or a render
    // that cannot run effects) fall back to whatever the query returned, so
    // consumers keep seeing the same shape they always did.
    data: hasChatLedgerRows ? ledger.rows : ledgerQuery.data,
  };
  const agentIsWorking = isStreaming || Boolean(runStatus.data?.active);
  // Stamp the watched run's start on the false->true transition (this
  // browser's send, or the poll first seeing work started elsewhere) and
  // freeze its duration when the run settles. Queued and paused time
  // counts: the label is the wall-clock span from when the run began to
  // when it settled. A queued turn's stream closes at admission, so
  // finalizeStream must not freeze it there: while the queue notice is up
  // the turn is still pending, and the freeze waits until the worker's run
  // actually settles (the stream-close freeze below likewise skips it). A
  // streamed turn also freezes in finalizeStream, before its live rows
  // clear; this effect is the backstop for work this browser did not stream.
  const previouslyWorkingRef = useRef(false);
  // The chat the last working observation belonged to. Leaving a chat
  // mid-run flips agentIsWorking false; without this guard that edge would
  // freeze a duration for a run that has not settled (and block the
  // restamp when the reader returns), so a chat switch is treated as a
  // fresh observation with no edge of its own.
  const previouslyWorkingChatRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const sameChat = previouslyWorkingChatRef.current === chatId;
    previouslyWorkingChatRef.current = chatId;
    const wasWorking = previouslyWorkingRef.current;
    previouslyWorkingRef.current = agentIsWorking;
    if (!sameChat) return;
    if (!wasWorking && agentIsWorking) {
      // A queued turn already stamped its start at send and has not
      // settled, so when the poll first sees the worker there is nothing
      // to restamp: keep the original start so the queued wait counts.
      if (runStartedAt === null) {
        setRunStartedAt(Date.now());
        setRunDurationSec(null);
      }
      return;
    }
    if (
      wasWorking &&
      !agentIsWorking &&
      !queueNotice &&
      runStartedAt !== null &&
      runDurationSec === null
    ) {
      setRunDurationSec((Date.now() - runStartedAt) / 1000);
    }
  }, [agentIsWorking, chatId, runStartedAt, runDurationSec, queueNotice]);
  const canStopRun =
    serverAcceptedTurn ||
    canStopChatWork({
      active: Boolean(runStatus.data?.active),
      queued: Boolean(queueNotice),
    });
  // The worker flips the deferred turn into a live agent run; at that point the
  // waiting notice has done its job and the normal working indicator takes over.
  useEffect(() => {
    if (runStatus.data?.active) setQueueNotice(null);
  }, [runStatus.data?.active]);
  // A run the poller watched end-to-end: when it flips to idle, pull the
  // transcript once more. The stream's settle path already does this for turns
  // this browser streamed; a queued turn (or work started from another
  // channel) has no such path, so without this its reply can sit unseen until
  // the slow idle poll - or a manual refresh.
  const previouslyActiveRunRef = useRef(false);
  useEffect(() => {
    const active = Boolean(runStatus.data?.active);
    const wasActive = previouslyActiveRunRef.current;
    previouslyActiveRunRef.current = active;
    if (wasActive && !active && chatId)
      void utils.chats.messages.invalidate({ chatId });
  }, [runStatus.data?.active, chatId, utils]);
  // A queued turn has no agent-run row yet, so it would otherwise look idle;
  // treat it as busy so the composer offers Stop, which cancels the queued item.
  const composerBusy = agentIsWorking || Boolean(queueNotice);
  // A notice belongs to the conversation it was raised in.
  useEffect(() => {
    setQueueNotice(null);
  }, [chatId]);
  // Stops the chat's in-flight agent run and its queued/running VM workflows
  // (the composer's send button turns into this stop button while Nova works).
  const stopRun = trpc.chats.stop.useMutation({
    onSuccess: () => {
      setQueueNotice(null);
      void runStatus.refetch();
    },
    onError: error => {
      // A failed stop leaves the run going: resume applying its stream and
      // release the held ledger.
      stopRequestedRef.current = false;
      setStopLedgerCutoffId(0);
      toast.error(
        error instanceof Error
          ? error.message
          : "Nova could not be stopped. Please try again."
      );
    },
  });
  const handleStopRun = () => {
    if (!chatId || stopRun.isPending || !canStopRun) return;
    // Freeze the transcript immediately: the run's remaining deltas are
    // dropped on arrival, so the text - and any thinking/tool updates - stop
    // growing the moment the button is pressed, however slow the cancel
    // round-trip (or a cold serverless instance) turns out to be. A queued
    // turn keeps its notice until the mutation confirms the cancel, so a
    // failed stop can still be retried.
    stopRequestedRef.current = true;
    // Hold the ledger at what is already on screen: rows the server persists
    // while it winds the run down (a finished tool, a flushed thinking block)
    // must not appear after the button was pressed. Zero means the chat has no
    // rows yet, so there is nothing to hold.
    setStopLedgerCutoffId(current =>
      current > 0
        ? current
        : (savedMessages.data ?? []).reduce(
            (max, message) => Math.max(max, message.id),
            0
          )
    );
    stopRun.mutate({ chatId });
  };
  // A stop pressed on work this browser is not streaming - a queued turn, or a
  // run started elsewhere - has no stream end to release the held ledger, so
  // release it (and the freeze) the moment the run is no longer active.
  useEffect(() => {
    if (agentIsWorking || stopLedgerCutoffId === 0) return;
    stopRequestedRef.current = false;
    setStopLedgerCutoffId(0);
  }, [agentIsWorking, stopLedgerCutoffId]);
  const revertChat = trpc.chats.revert.useMutation();

  const refreshMessages = async (): Promise<boolean> => {
    try {
      const result = await savedMessages.refetch();
      return !result.isError;
    } catch {
      return false;
    }
  };
  const finalizeStream = async (
    streamChatId: string,
    attemptId: number,
    preserveError = false
  ): Promise<boolean> => {
    const ownsAttempt = () =>
      viewedChatIdRef.current === streamChatId &&
      streamAttemptRef.current === attemptId;
    // The stream has ended: release the stop hold and show the ledger it was
    // holding back (the run's rows, including the stopped-reply notice, are
    // persisted by the time the stream closes).
    stopRequestedRef.current = false;
    setStopLedgerCutoffId(0);
    // The reader left this conversation while its turn was still streaming.
    // The server's ledger holds the turn and the poller will surface it when
    // that chat is opened again, so do not touch the state on screen now.
    if (!ownsAttempt()) return true;
    // The stream has ended: stamp the settle time now, before the ledger
    // refresh below. A slow refresh must not stretch the displayed
    // duration past when the run actually finished.
    const settledAt = Date.now();
    const refreshed = await refreshMessages();
    if (!ownsAttempt()) return true;
    // The status poll now runs every few seconds, so the run is checked once
    // here as the stream closes - otherwise the composer would keep offering
    // Stop (and hide the reply's follow-up chips) until the next poll.
    // Freeze the watched run's duration as the stream closes, while the
    // start stamp is still on record and the live rows are still on screen.
    // A queued turn's stream closes at admission, while its notice is still
    // up and the worker has not run yet: freezing here would record only
    // the queue wait and drop the run itself, so leave the stamp in place
    // for the settle effect above to freeze when the work actually ends.
    if (!queueNoticeRef.current) {
      setRunDurationSec(current =>
        current ??
        (runStartedAtRef.current !== null
          ? (settledAt - runStartedAtRef.current) / 1000
          : null)
      );
    }
    void runStatus.refetch();
    setIsStreaming(false);
    setServerAcceptedTurn(false);
    if (refreshed) {
      setPendingUserMessage(current =>
        current?.chatId === streamChatId ? null : current
      );
      setLiveEvents([]);
      // One more read a few seconds later: if the server persisted the final
      // rows just after closing the stream (a queued turn's worker landing a
      // beat late), this closes the gap without making the reader refresh.
      window.setTimeout(() => {
        if (viewedChatIdRef.current === streamChatId) void refreshMessages();
      }, 4_000);
    } else {
      if (!preserveError)
        setStreamError({
          kind: "reload",
          message:
            "Nova replied, but it could not be reloaded yet. Please wait a moment before sending again.",
        });
      toast.error(
        "Nova replied, but it could not be reloaded yet. Please wait a moment before sending again."
      );
    }
    return refreshed;
  };
  /**
   * Streams a message into `targetChatId`, reused by the active-chat composer
   * and the one-shot kickoff intents. Resolves true when the turn streamed
   * to completion and false on any failure, so callers that need a confirmed
   * send (e.g. the team kickoff's one-shot intent) can react to it.
   */
  const sendMessage = async (
    targetChatId: string,
    content: string,
    images: string[] = [],
    files: ChatFileUpload[] = [],
    planApprovalRevision?: string
  ): Promise<boolean> => {
    userScrolledUpRef.current = false;
    // Supersede any stream still running (a previous send, or one left behind
    // by the chat we came from) before taking over the view.
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    streamOwnerChatIdRef.current = targetChatId;
    const attemptId = ++streamAttemptRef.current;
    const toPersist = savedMessages.data ?? [];
    setBaselineMessageId(
      toPersist.length ? Math.max(...toPersist.map(message => message.id)) : 0
    );
    setRunStartedAt(Date.now());
    setRunDurationSec(null);
    setPendingUserMessage({ chatId: targetChatId, content });
    setStreamError(null);
    setLiveEvents([]);
    setQueueNotice(null);
    setPriorityNotice(null);
    setServerAcceptedTurn(false);
    stopRequestedRef.current = false;
    setStopLedgerCutoffId(0);
    setIsStreaming(true);
    try {
      const token = await getNeonAccessToken().catch(() => null);
      const response = await fetch("/api/chat/stream", {
        method: "POST",
        credentials: "include",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          chatId: targetChatId,
          content,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          // Only present when the user accepted location sharing in
          // Settings; absent means "not shared" and the prompt omits it.
          // Scoped to the signed-in account (see getSharedLocationLabel);
          // the server resolves its saved setting as the consent record
          // regardless of what arrives here.
          ...(() => {
            const label = getSharedLocationLabel(user?.id);
            return label ? { locationLabel: label } : {};
          })(),
          ...(planApprovalRevision ? { planApprovalRevision } : {}),
          ...(images.length ? { images } : {}),
          ...(files.length ? { files } : {}),
        }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        throw new Error(
          typeof payload?.error === "string"
            ? payload.error
            : "Nova could not start this response. Please retry shortly."
        );
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Stream not supported");
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines)
          if (line.startsWith("data: ")) {
            const data = line.slice(6).trim();
            if (data === "[DONE]") {
              const finalized = await finalizeStream(targetChatId, attemptId);
              // The run consumed credits and may have created or retitled the
              // chat: refresh the sidebar, the archive, and the credit chip
              // directly instead of relying on a background poll.
              await Promise.all([
                utils.workspace.computer.invalidate(),
                utils.workspace.chats.invalidate(),
                utils.usage.status.invalidate(),
              ]);
              return finalized;
            }
            // A stream that belongs to a chat the reader has navigated away
            // from must not write its events into the current view. Skipping
            // them here is safe: the persisted ledger carries the same rows.
            if (viewedChatIdRef.current !== targetChatId) continue;
            // Stop was pressed: freeze the view. Whatever the run streams
            // while the server winds it down (including the "Stopped" notice
            // itself) is dropped here and arrives through the ledger refresh.
            if (stopRequestedRef.current) continue;
            try {
              const parsed = JSON.parse(data) as {
                type?: string;
                tool?: ToolActivity;
                message?: string;
                choices?: Array<{ delta?: { content?: string } }>;
              };
              if (parsed.type === "started") {
                setServerAcceptedTurn(true);
                continue;
              }
              if (parsed.type === "queued") {
                setServerAcceptedTurn(true);
                setQueueNotice(
                  typeof parsed.message === "string" ? parsed.message : null
                );
                continue;
              }
              if (parsed.type === "priority") {
                setPriorityNotice(
                  typeof parsed.message === "string" ? parsed.message : null
                );
                continue;
              }
              if (
                parsed.type === "error" ||
                (typeof (parsed as { error?: unknown }).error === "string" &&
                  !(parsed as { choices?: unknown }).choices)
              ) {
                throw new Error(
                  typeof (parsed as { error?: unknown }).error === "string"
                    ? (parsed as { error: string }).error
                    : "Nova could not complete this response."
                );
              }
              if (parsed.type === "tool" && parsed.tool?.id) {
                setLiveEvents(previous =>
                  upsertLiveToolEvent(previous, parsed.tool!)
                );
                continue;
              }
              setLiveEvents(previous =>
                appendLiveTextDelta(
                  previous,
                  parsed.choices?.[0]?.delta?.content || ""
                )
              );
            } catch {
              /* Ignore malformed stream fragments. */
            }
          }
      }
      return await finalizeStream(targetChatId, attemptId);
    } catch (error) {
      // Navigating away (or being superseded) aborts the fetch; the run keeps
      // going on the server and the ledger carries its result, so there is
      // nothing to report to a view that is no longer showing this chat.
      if ((error as { name?: string } | null)?.name === "AbortError")
        return false;
      console.error("Stream error:", error);
      const message =
        error instanceof Error ? error.message : "Failed to send message";
      if (
        viewedChatIdRef.current === targetChatId &&
        streamAttemptRef.current === attemptId
      ) {
        // Keep the optimistic user bubble visible even when the server rejected
        // the request before it could persist the row. If it did persist the row,
        // reconciliation hides this copy and avoids a duplicate.
        setPendingUserMessage({ chatId: targetChatId, content });
        setServerAcceptedTurn(false);
        setIsStreaming(false);
        setStreamError({ kind: "send", message });
      }
      await finalizeStream(targetChatId, attemptId, true);
      return false;
    } finally {
      if (streamAbortRef.current === controller) {
        // A stream that ends (naturally or aborted) after the reader moved on
        // must still leave its marker: navigation can update the viewed chat
        // between the fetch settling and the chat-switch effect running, and
        // the effect only marks a controller that is still live. Marking here
        // covers that gap; it is a no-op when the chat is still on screen.
        if (viewedChatIdRef.current !== targetChatId)
          markChatAway(targetChatId);
        streamAbortRef.current = null;
        streamOwnerChatIdRef.current = undefined;
      }
    }
  };
  // Pending env-var value requests for the open chat: the agent raised one
  // via set_env_var without a value, so the composer becomes a secure value
  // input until it is fulfilled or dismissed. Queried only while the chat is
  // idle - a working run keeps the normal composer (with its Stop button) -
  // and polled slowly so a request raised mid-run appears once the run ends.
  const envVarRequests = trpc.workspace.envVarRequests.useQuery(
    { chatId: chatId ?? "" },
    {
      enabled: Boolean(chatId) && !composerBusy,
      retry: false,
      refetchOnWindowFocus: false,
      refetchInterval: Boolean(chatId) ? 10_000 : false,
      refetchIntervalInBackground: false,
    }
  );
  const pendingEnvVarRequests = envVarRequests.data ?? [];
  const fulfillEnvVar = trpc.workspace.fulfillEnvVarRequest.useMutation();
  const cancelEnvVar = trpc.workspace.cancelEnvVarRequest.useMutation();
  // Fulfils one request: the value goes straight to the server's encrypted
  // store, then the conversation resumes with a short continuation message
  // naming the variable only - the value itself never appears in a chat
  // message, so it can never reach the model.
  const fulfillEnvVarRequest = async (
    request: { id: number; name: string },
    value: string
  ) => {
    const trimmed = value.trim();
    if (!chatId || !trimmed || fulfillEnvVar.isPending) return;
    try {
      await fulfillEnvVar.mutateAsync({ id: request.id, value: trimmed });
      await utils.workspace.envVarRequests.invalidate({ chatId });
      toast.success(`${request.name} saved`);
      await sendMessage(
        chatId,
        `I've entered the value for ${request.name} - it's saved now. Continue where you left off.`
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Nova could not save that value. Please try again."
      );
    }
  };
  // Dismisses one request (the user chose not to provide a value): the
  // normal composer comes back and the agent can be told another way.
  const dismissEnvVarRequest = async (request: { id: number }) => {
    if (!chatId || cancelEnvVar.isPending) return;
    try {
      await cancelEnvVar.mutateAsync({ id: request.id });
      await utils.workspace.envVarRequests.invalidate({ chatId });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Nova could not dismiss that request. Please try again."
      );
    }
  };
  const submit = async (event: FormEvent | React.KeyboardEvent) => {
    event.preventDefault();
    const decision = decideComposerSubmit({
      busy: composerBusy,
      draft,
      attachments: composerAttachments,
      chatId,
    });
    if (decision.kind === "stop") {
      // Stop is available only once the server has admitted the run or queue
      // item; before that, this submission cannot be cancelled reliably.
      if (canStopRun) handleStopRun();
      // Never swallow a typed message silently: if the reader clearly meant to
      // send (non-empty draft, no attachment riding along), say so - throttled
      // so hammering Enter doesn't spam. The draft is kept (we return before
      // clearing it), so nothing the user wrote is lost.
      if (draft.trim() && !composerAttachments.length) {
        const now = Date.now();
        if (now - lastBlockedSendNoticeAtRef.current >= BLOCKED_SEND_NOTICE_COOLDOWN_MS) {
          lastBlockedSendNoticeAtRef.current = now;
          toast.info(
            canStopRun
              ? "Nova is still working, so that message wasn't sent. Your text is kept in the box - press Stop when it's done, then send."
              : "Nova is still starting, so that message wasn't sent. Your text is kept in the box; Stop will be available once the turn is admitted."
          );
        }
      }
      return;
    }
    if (decision.kind === "noop") return;
    setDraft("");
    setComposerAttachments([]);
    await sendMessage(chatId!, decision.content, decision.images, decision.files);
  };
  /**
   * Regenerates the thread from one message: reverts history from the anchor
   * onwards, then resends the anchor's prompt as a fresh turn. An assistant
   * anchor regenerates from its preceding user message instead.
   */
  const handleRegenerate = async (
    anchorId: number,
    anchorRole: "user" | "assistant",
    anchorContent: string
  ) => {
    if (!chatId || agentIsWorking || revertChat.isPending) return;
    const all = savedMessages.data ?? [];
    let revertFromId = anchorId;
    let resendContent = anchorContent;
    if (anchorRole === "assistant") {
      const previousUser = [...all]
        .reverse()
        .find(
          message =>
            message.id < anchorId &&
            message.role === "user" &&
            !isInternalChatMessage(message.content)
        );
      if (!previousUser) {
        toast.error("There is no earlier message to regenerate from.");
        return;
      }
      revertFromId = previousUser.id;
      resendContent = previousUser.content;
    }
    if (!resendContent.trim()) {
      toast.error("There is nothing to regenerate here.");
      return;
    }
    try {
      await revertChat.mutateAsync({ chatId, messageId: revertFromId });
      // Revert deletes the message and everything after it, so the incremental
      // read has to start over: appending after the old cursor would keep the
      // deleted tail on screen. Resetting the cursor makes the next fetch the
      // full ledger again; the tick lets the new query key land first.
      appliedLedgerPayloadRef.current = null;
      setLedger({ chatId, rows: [], cursor: undefined });
      await new Promise(resolve => setTimeout(resolve, 0));
      const refreshed = await savedMessages.refetch();
      // A cached pre-revert payload can land in the emptied ledger while
      // this refetch is in flight, and a same-chat merge only appends — so
      // replace wholesale with the fresh history instead of merging into
      // whatever stale rows arrived first. Without this the deleted tail
      // survives in the ledger until the next reload.
      if (refreshed.data && viewedChatIdRef.current === chatId) {
        appliedLedgerPayloadRef.current = refreshed.data;
        setLedger(mergeChatLedger(EMPTY_CHAT_LEDGER, refreshed.data, chatId));
      }
      await sendMessage(chatId, resendContent);
    } catch (error) {
      // The revert already happened: put the prompt back in the composer so
      // a failed regeneration never eats what the user wrote.
      setDraft(resendContent);
      toast.error(
        error instanceof Error
          ? error.message
          : "Nova could not regenerate that reply."
      );
    }
  };
  // A chat opened from Settings' "Start guided setup" link begins with the
  // personalisation kickoff, once. The intent is stripped from the URL so a
  // refresh or share does not send it again.
  useEffect(() => {
    if (!chatId || !personaliseIntent || personaliseStartedRef.current) return;
    if (savedMessages.isLoading || agentIsWorking) return;
    if ((savedMessages.data ?? []).length > 0) return;
    personaliseStartedRef.current = true;
    const params = new URLSearchParams(window.location.search);
    params.delete("personalise");
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ""}`
    );
    void sendMessage(chatId, PERSONALISATION_KICKOFF);
  }, [
    chatId,
    personaliseIntent,
    savedMessages.isLoading,
    savedMessages.data,
    agentIsWorking,
  ]);

  // A chat opened from the Agents page's team builder begins with the team's
  // plan-mode kickoff, once. It only fires after the chat history and the
  // workspace data have loaded *successfully* (a failed query must neither
  // read as an empty history nor drop the real goal), and the URL intent is
  // consumed only after the send is confirmed - or when history already
  // exists - so a failed send stays retryable while a success can never
  // re-send on refresh or share.
  useEffect(() => {
    if (!chatId || !teamStartIntent || teamKickoffSentRef.current) return;
    if (
      savedMessages.isLoading ||
      savedMessages.isError ||
      computer.isLoading ||
      computer.isError ||
      agentIsWorking
    )
      return;
    const stripIntent = () => {
      const params = new URLSearchParams(window.location.search);
      params.delete("teamstart");
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ""}`
      );
    };
    // The chat already has history: the kickoff happened (or the user spoke
    // first), so consume the stale intent without sending.
    if ((savedMessages.data ?? []).length > 0) {
      teamKickoffSentRef.current = true;
      stripIntent();
      return;
    }
    const goal =
      (computer.data?.chats ?? []).find(chat => chat.id === chatId)?.teamGoal ??
      "";
    // Claim synchronously so overlapping effect runs cannot double-send; on
    // a failed send release the claim and keep the URL flag so the kickoff
    // retries (the message poll recovers first, then a refresh).
    teamKickoffSentRef.current = true;
    void sendMessage(chatId, teamPlanKickoff(goal)).then(sent => {
      if (sent) {
        stripIntent();
        return;
      }
      teamKickoffSentRef.current = false;
    });
  }, [
    chatId,
    teamStartIntent,
    savedMessages.isLoading,
    savedMessages.isError,
    savedMessages.data,
    agentIsWorking,
    computer.isLoading,
    computer.isError,
    computer.data,
  ]);

  return {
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
    handleStopRun,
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
    fulfillingEnvVarRequest: fulfillEnvVar.isPending,
  };
}
