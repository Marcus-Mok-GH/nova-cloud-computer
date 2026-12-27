/**
 * Presentation pieces of the workspace chat screen, extracted from
 * pages/Workspace.tsx: the image attachment tray, the per-message action
 * buttons (copy, regenerate, speak), the typing indicator and the error
 * screen. Pure rendering - the chat state and streaming loop stay in the
 * page component.
 */
import React, { useState, useEffect, useRef } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  File,
  FileAudio,
  FileText,
  Link2,
  RefreshCw,
  Square,
  Volume2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import DashboardLayout from "@/components/DashboardLayout";
import NovaLogo from "@/components/NovaLogo";
import { formatFileSize } from "@/lib/formatFileSize";
import {
  speakMessage,
  speechRunIdFromEvent,
  stopAllSpeech,
  stripMarkdownForSpeech,
  TTS_START_EVENT,
  TTS_STOP_EVENT,
} from "@/lib/speech";
import type { ChatComposerAttachment } from "@/lib/fileAttachments";
import {
  formatMessageTime,
  toolActivityActor,
} from "@/lib/chatMessages";
import type {
  TurnRenderItem,
  ToolActivity,
  MessageCitation,
} from "@/lib/chatMessages";
import { citationHost } from "@shared/citations";
import { ownerAccentVar, useInOwnerBlock } from "@/lib/ownerBlock";

/**
 * One message's actions - copy, read aloud, regenerate - revealed when the
 * reader hovers the message on a pointer device and shown on focus for
 * keyboard and touch users, so the thread rests as readable text instead of
 * a row of permanent chrome. The buttons keep the labels and test affordances
 * the buttons themselves render; this wrapper only controls visibility.
 */
export function MessageActions({
  children,
  align = "end",
}: {
  children: React.ReactNode;
  align?: "start" | "end";
}) {
  const alignClass =
    align === "start"
      ? "left-0 flex-row"
      : "right-0 flex-row-reverse justify-end";
  return (
    <div
      className={`pointer-events-none absolute -top-3 z-20 flex gap-1.5 opacity-0 transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 ${alignClass}`}
    >
      <span className="pointer-events-auto flex gap-1.5 rounded-lg border border-foreground/[0.12] bg-card/95 p-1 shadow-md backdrop-blur dark:border-white/[0.14]">
        {children}
      </span>
    </div>
  );
}

/**
 * The quiet clock above a turn's user message. It used to carry a "turn N"
 * number, a snippet of the ask, and a tally of the turn's tool calls; that
 * numbered masthead read as chrome over every user bubble, so only the time
 * remains.
 */
export function TurnTimestamp({
  createdAt,
}: {
  createdAt: TurnRenderItem["createdAt"];
}) {
  const time = formatMessageTime(createdAt ?? null);
  if (!time) return null;
  return (
    <div
      data-testid="turn-timestamp"
      className="flex items-center"
    >
      <span className="shrink-0 font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] tabular-nums text-muted-foreground">
        {time}
      </span>
    </div>
  );
}

/**
 * Names who made a tool call. Nova's own calls are the thread's default
 * voice and render nothing; every sub-agent is named in place, so an
 * editor's "Write File" cannot be mistaken for Nova's own step. Exact steps
 * the server tagged carry their actor's label; ownerless legacy rows fall
 * back to their tool name, which is how those rows were emitted.
 */
export function ToolOwnerBadge({ activity }: { activity: ToolActivity }) {
  const actor = toolActivityActor(activity);
  const inOwnerBlock = useInOwnerBlock();
  if (actor.owner === "nova" || inOwnerBlock) return null;
  const accent = ownerAccentVar(actor.owner);
  return (
    <span
      data-testid="tool-owner-badge"
      title={actor.description}
      className="shrink-0 rounded-full border px-1.5 py-px text-[9.5px] font-bold tracking-wide"
      style={{
        color: accent,
        borderColor: `color-mix(in oklch, ${accent} 35%, transparent)`,
        background: `color-mix(in oklch, ${accent} 12%, transparent)`,
      }}
    >
      {actor.label}
    </span>
  );
}

/** The tray glyph for a non-image attachment, chosen by content type. */
function FileAttachmentGlyph({ mimeType }: { mimeType: string }) {
  if (mimeType.startsWith("audio/"))
    return <FileAudio className="size-4 text-muted-foreground" />;
  if (mimeType.startsWith("text/") || mimeType === "application/pdf")
    return <FileText className="size-4 text-muted-foreground" />;
  return <File className="size-4 text-muted-foreground" />;
}

/** Thumbnail strip of the images and files queued for the next message. */
export function AttachmentTray({
  attachments,
  onRemove,
}: {
  attachments: ChatComposerAttachment[];
  onRemove: (id: string) => void;
}) {
  if (!attachments.length) return null;
  return (
    <div className="flex flex-wrap gap-2 px-1 pb-2">
      {attachments.map(attachment =>
        attachment.kind === "image" ? (
          <div
            key={attachment.id}
            className="relative size-16 overflow-hidden rounded-lg border border-foreground/[0.12] bg-muted/40 dark:border-white/[0.12]"
          >
            <img
              src={attachment.dataUri}
              alt={attachment.name}
              className="size-full object-cover"
            />
            <button
              type="button"
              onClick={() => onRemove(attachment.id)}
              aria-label={`Remove ${attachment.name}`}
              className="absolute end-0.5 top-0.5 grid size-5 place-items-center rounded-full bg-black/65 text-white transition hover:bg-black/85"
            >
              <X className="size-3" />
            </button>
          </div>
        ) : (
          <div
            key={attachment.id}
            title={`${attachment.name} (${formatFileSize(attachment.sizeBytes)})`}
            className="relative flex size-16 flex-col items-center justify-center gap-1 overflow-hidden rounded-lg border border-foreground/[0.12] bg-muted/40 px-1 text-center dark:border-white/[0.12]"
          >
            <FileAttachmentGlyph mimeType={attachment.mimeType} />
            <span className="w-full truncate text-[9px] font-semibold leading-tight text-foreground">
              {attachment.name}
            </span>
            <span className="text-[9px] font-medium leading-none text-muted-foreground">
              {formatFileSize(attachment.sizeBytes)}
            </span>
            <button
              type="button"
              onClick={() => onRemove(attachment.id)}
              aria-label={`Remove ${attachment.name}`}
              className="absolute end-0.5 top-0.5 grid size-5 place-items-center rounded-full bg-black/65 text-white transition hover:bg-black/85"
            >
              <X className="size-3" />
            </button>
          </div>
        )
      )}
    </div>
  );
}

/**
 * The web sources one reply gathered - the report sources of a research call
 * and the pages it opened - folded into a collapsible under that reply. It
 * stays collapsed until the reader asks for it: an answer that consulted a
 * dozen pages should read as an answer, with its evidence one click away
 * instead of a wall of links under every message.
 */
export function MessageCitations({
  citations,
}: {
  citations?: MessageCitation[];
}) {
  const [open, setOpen] = useState(false);
  if (!citations || citations.length === 0) return null;
  return (
    <div data-testid="message-citations" className="mt-2">
      <button
        type="button"
        onClick={() => setOpen(previous => !previous)}
        aria-expanded={open}
        aria-label={`Citations (${citations.length} sources)`}
        className="inline-flex items-center gap-1.5 rounded-lg border border-foreground/[0.12] bg-card/70 px-2.5 py-1 text-[11px] font-semibold text-muted-foreground transition hover:border-primary/40 hover:text-foreground dark:border-white/[0.12] dark:bg-white/[0.03]"
      >
        <Link2 className="size-3" />
        Citations
        <span className="rounded-full bg-foreground/[0.07] px-1.5 py-px font-mono text-[10px] tabular-nums text-foreground/80 dark:bg-white/[0.10] dark:text-white/80">
          {citations.length}
        </span>
        <ChevronDown
          className={`size-3 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div className="tool-panel-anim">
          <div className="tool-panel-anim-body">
            <ol
              data-testid="message-citations-list"
              className="mt-1.5 flex flex-col gap-1.5 border-s border-foreground/[0.08] ps-3 dark:border-white/[0.08]"
            >
              {citations.map((citation, index) => {
                const host = citationHost(citation.url);
                const title = citation.title || host;
                return (
                  <li
                    key={citation.url}
                    className="flex min-w-0 items-baseline gap-2"
                  >
                    {/* `min-w` rather than a fixed width: a long list numbers
                        past nine and the index must not crowd the title. */}
                    <span className="min-w-3 shrink-0 text-end font-mono text-[10px] font-semibold tabular-nums text-muted-foreground">
                      {index + 1}
                    </span>
                    <div className="min-w-0">
                      <a
                        href={citation.url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="citation-link block truncate text-[13px] font-medium"
                      >
                        {title}
                      </a>
                      {title !== host && (
                        <span className="block truncate font-mono text-[10px] text-muted-foreground">
                          {host}
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Copies one chat message to the clipboard. The label flips to "Copied" for a
 * couple of seconds so the action is confirmed in place instead of with a toast
 * that would cover the thread.
 */
export function CopyMessageButton({
  text,
  className = "",
}: {
  text: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    []
  );

  const copy = async () => {
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (resetTimer.current) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Could not copy that message.");
    }
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={copied ? "Message copied" : "Copy message"}
      className={`inline-flex shrink-0 items-center gap-1.5 border border-foreground/[0.12] bg-background/70 px-2 py-1 text-[11px] font-semibold text-muted-foreground transition hover:border-primary/50 hover:text-foreground dark:border-white/[0.12] dark:hover:border-primary/50 ${className}`}
    >
      {copied ? (
        <Check className="size-3 text-emerald-500" />
      ) : (
        <Copy className="size-3" />
      )}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/**
 * Regenerates the thread from one message. Opens a confirmation first: on
 * confirm the history from the anchor onwards is permanently removed and
 * Nova generates a fresh reply.
 */
export function RegenerateMessageButton({
  disabled = false,
  pending = false,
  className = "",
  onConfirm,
}: {
  disabled?: boolean;
  pending?: boolean;
  className?: string;
  onConfirm: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const handleConfirm = async () => {
    if (confirming) return;
    setConfirming(true);
    try {
      await onConfirm();
      setOpen(false);
    } finally {
      setConfirming(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <button
        type="button"
        onClick={() => {
          if (!disabled && !pending) setOpen(true);
        }}
        disabled={disabled || pending}
        aria-label="Regenerate from here"
        title="Regenerate from here"
        className={`inline-flex shrink-0 items-center gap-1.5 border border-foreground/[0.12] bg-background/70 px-2 py-1 text-[11px] font-semibold text-muted-foreground transition hover:border-primary/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/[0.12] dark:hover:border-primary/50 ${className}`}
      >
        <RefreshCw className="size-3" />
        {pending ? "Working…" : "Regenerate"}
      </button>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Regenerate from here?</AlertDialogTitle>
          <AlertDialogDescription>
            History will be reverted until that point. This message and every
            message after it will be permanently removed, then Nova will
            generate a new reply. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={confirming}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={confirming} onClick={() => void handleConfirm()}>
            {confirming ? "Regenerating…" : "Revert & regenerate"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Reads a chat message aloud - the browser's own free speech synthesis when it
 * has a voice to speak with, otherwise a server-synthesised voice (also free,
 * no key). Toggles to Stop while speaking; starting another message stops the
 * current one.
 */
export function SpeakMessageButton({
  text,
  disabled = false,
  className = "",
}: {
  text: string;
  disabled?: boolean;
  className?: string;
}) {
  const [speaking, setSpeaking] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  // Bumped by every toggle and by another button starting, so a request that
  // resolves after its run was superseded never updates this button again.
  const runIdRef = useRef(0);
  // The speech run this button started. speakMessage reports it before the
  // start event is dispatched, so the event this button causes is recognised
  // as its own - ignoring it is what stops a button from cancelling the
  // playback it just asked for.
  const mySpeechRunIdRef = useRef<number | null>(null);

  useEffect(() => {
    const handleStart = (event: Event) => {
      if (speechRunIdFromEvent(event) === mySpeechRunIdRef.current) return;
      // A newer speak() call cancels this one; drop the stale stop handle
      // so unmounting this button cannot cut off the new message.
      runIdRef.current += 1;
      stopRef.current = null;
      setSpeaking(false);
    };
    const handleStop = () => {
      runIdRef.current += 1;
      stopRef.current = null;
      setSpeaking(false);
    };
    window.addEventListener(TTS_START_EVENT, handleStart);
    window.addEventListener(TTS_STOP_EVENT, handleStop);
    return () => {
      window.removeEventListener(TTS_START_EVENT, handleStart);
      window.removeEventListener(TTS_STOP_EVENT, handleStop);
    };
  }, []);

  useEffect(
    () => () => {
      runIdRef.current += 1;
      stopRef.current?.();
      stopRef.current = null;
    },
    []
  );

  const toggle = async () => {
    if (disabled) return;
    if (speaking) {
      stopAllSpeech();
      stopRef.current = null;
      runIdRef.current += 1;
      setSpeaking(false);
      return;
    }
    const clean = stripMarkdownForSpeech(text);
    if (!clean) {
      toast.error("There is nothing to read aloud in that message.");
      return;
    }
    runIdRef.current += 1;
    const runId = runIdRef.current;
    setSpeaking(true);
    // Choosing an engine may wait on the browser's voice list, so the stop
    // handle arrives asynchronously: a toggle that lands first wins.
    const stop = await speakMessage(clean, {
      onStart: speechRunId => {
        // Record which speech run this button started, so its own start
        // event is ignored rather than cancelling the playback.
        mySpeechRunIdRef.current = speechRunId;
      },
      onEnd: () => {
        if (runId !== runIdRef.current) return;
        stopRef.current = null;
        setSpeaking(false);
      },
      onError: () => {
        if (runId !== runIdRef.current) return;
        stopRef.current = null;
        setSpeaking(false);
        toast.error("Could not read that message aloud.");
      },
    });
    if (runId !== runIdRef.current) {
      // The user stopped, or another button started a message, while the
      // request was in flight.
      stop();
      return;
    }
    stopRef.current = stop;
  };

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={disabled}
      aria-label={speaking ? "Stop reading" : "Read message aloud"}
      aria-pressed={speaking}
      className={`inline-flex shrink-0 items-center gap-1.5 border border-foreground/[0.12] bg-background/70 px-2 py-1 text-[11px] font-semibold text-muted-foreground transition hover:border-primary/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/[0.12] dark:hover:border-primary/50 ${className}`}
    >
      {speaking ? (
        <Square className="size-3 fill-current" />
      ) : (
        <Volume2 className="size-3" />
      )}
      {speaking ? "Stop" : "Read aloud"}
    </button>
  );
}

/**
 * Replaces the message box while the agent is waiting on a value only the
 * user can supply - an environment variable requested with set_env_var and no
 * value. The value is submitted straight to the server's encrypted store; it
 * is never sent as a chat message, so it never reaches the model. Dismissing
 * returns the ordinary composer untouched.
 */
export function EnvVarRequestComposer({
  request,
  remaining,
  busy = false,
  onSubmit,
  onDismiss,
}: {
  request: { id: number; name: string; reason: string | null };
  /** How many further requests are queued behind this one. */
  remaining?: number;
  busy?: boolean;
  onSubmit: (value: string) => void | Promise<void>;
  onDismiss: () => void | Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [visible, setVisible] = useState(false);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    setValue("");
    void onSubmit(trimmed);
  };
  return (
    <div data-testid="env-var-request" className="px-0.5 pb-0.5">
      <div
        role="status"
        className="mx-2 mb-1.5 border-s-2 border-primary bg-primary/[0.06] px-3 py-2 text-xs font-semibold text-foreground"
      >
        Nova needs the value for{' '}
        <span className="font-bold">{request.name}</span>
        {remaining && remaining > 0
          ? ` (one of ${remaining + 1} requested values)`
          : ""}
        {request.reason ? (
          <span className="block pt-0.5 font-normal text-muted-foreground">
            {request.reason}
          </span>
        ) : null}
        <span className="block pt-0.5 font-normal text-muted-foreground">
          Enter it below - it's saved encrypted and is never posted in the
          chat.
        </span>
      </div>
      <form
        onSubmit={submit}
        className="flex items-center gap-2 border border-foreground/[0.08] bg-background/55 p-2 ps-3.5 dark:border-white/[0.08] dark:bg-white/[0.035]"
      >
        <input
          type={visible ? "text" : "password"}
          value={value}
          onChange={event => setValue(event.target.value)}
          placeholder={`Value for ${request.name}`}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label={`Value for ${request.name}`}
          className="min-h-10 flex-1 bg-transparent px-0 py-1.5 text-[16px] leading-6 text-foreground outline-none placeholder:text-muted-foreground sm:text-[15px]"
        />
        <button
          type="button"
          onClick={() => setVisible(previous => !previous)}
          aria-label={visible ? "Hide value" : "Show value"}
          title={visible ? "Hide value" : "Show value"}
          className="grid size-10 shrink-0 place-items-center rounded-lg text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]"
        >
          {visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
        <button
          type="button"
          onClick={() => void onDismiss()}
          disabled={busy}
          aria-label="Dismiss this request"
          title="Dismiss"
          className="grid size-10 shrink-0 place-items-center rounded-lg text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50 dark:hover:bg-white/[0.08]"
        >
          <X className="size-4" />
        </button>
        <button
          type="submit"
          disabled={!value.trim() || busy}
          aria-label="Save value"
          className={
            value.trim() && !busy
              ? "grid size-10 shrink-0 place-items-center rounded-lg bg-foreground text-background shadow-sm transition hover:-translate-y-0.5 hover:shadow-md dark:bg-white dark:text-black"
              : "grid size-10 shrink-0 place-items-center rounded-lg bg-foreground/[0.07] text-muted-foreground transition dark:bg-white/[0.08]"
          }
        >
          <ArrowUp className="size-4" />
        </button>
      </form>
    </div>
  );
}

export function WorkspaceError({ onRetry }: { onRetry: () => void }) {
  return (
    <DashboardLayout>
      <div className="grid min-h-[65vh] place-items-center px-4 text-center">
        <div>
          <NovaLogo size={40} className="mx-auto" />
          <h1 className="mt-4 text-2xl font-extrabold tracking-tight">
            Nova could not open your computer.
          </h1>
          <p className="mt-2 text-sm text-muted-foreground dark:text-muted-foreground">
            Your workspace remains private. Try reconnecting to your computer.
          </p>
          <Button
            className="mt-5 rounded-full bg-primary hover:bg-primary/90"
            onClick={onRetry}
          >
            Try again
          </Button>
        </div>
      </div>
    </DashboardLayout>
  );
}
