import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  Github,
  Loader2,
  Mail,
  Rocket,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import type { ToolActivity } from "@/lib/chatMessages";
import { trpc } from "@/lib/trpc";
import { MarkdownText } from "@/lib/markdown";
import { WorkingAnimation } from "@/components/WorkingAnimation";
import { BrowserLivestream } from "@/components/BrowserLivestream";
import { BrowserSessionPanel } from "@/components/BrowserSessionPanel";
import { pluralize } from "@shared/text";

/* ------------------------------------------------------------------ *
 * Shared building blocks
 * ------------------------------------------------------------------ */

/**
 * Parses a tool call's raw JSON arguments (activity.args.arguments). Args can
 * still be truncated while a call streams, so anything that is not a plain
 * object falls back to an empty record and callers render from the tool name.
 */
function parseToolArgs(activity: ToolActivity): Record<string, unknown> {
  if (typeof activity.args?.arguments !== "string") {
    // A few producers emit the identifying fields directly
    // (args.path / args.command) instead of the JSON-string shape.
    // Accept them as-is so the label still names the file or command.
    const direct: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(activity.args ?? {})) {
      if (typeof entry === "string" && entry) direct[key] = entry;
    }
    return direct;
  }
  try {
    const parsed = JSON.parse(activity.args.arguments);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    /* truncated or malformed - fall back to the tool name */
    return {};
  }
}

/** Trimmed string value of one argument key, or "" when absent/not a string. */
function trimmedArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

/** The amber spinner line shown while a tool - or the model - is working. */
function LiveNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs font-medium text-amber-600 dark:text-amber-400">
      {children}
    </p>
  );
}

/** Settled body of a panel: the full response as Markdown, or the fallback. */
function MarkdownDetail({
  detail,
  fallback,
}: {
  detail?: string;
  fallback: React.ReactNode;
}) {
  if (detail)
    return (
      <div className="break-words text-sm leading-6 text-foreground">
        <MarkdownText text={detail} />
      </div>
    );
  // An element fallback renders as-is: LiveNote already returns a <p>, and
  // wrapping it in another one nests paragraphs the HTML parser will not keep.
  if (React.isValidElement(fallback)) return <>{fallback}</>;
  return <p className="text-xs text-muted-foreground">{fallback}</p>;
}

/** Research-style panel: scrolls its own streamed report. */
const RESEARCH_PANEL_CLASS =
  "mt-2 max-h-72 w-full min-w-0 overflow-x-hidden overflow-y-auto rounded-xl bg-foreground/[0.03] px-3.5 py-3 dark:bg-white/[0.04]";

/** Solver panel: an input/output stack rather than a scroll region. */
const SOLVE_EQUATION_PANEL_CLASS =
  "mt-2 flex w-full min-w-0 flex-col gap-2.5 rounded-xl bg-foreground/[0.03] px-3.5 py-3 dark:bg-white/[0.04]";

/** Frame shared by the headered panels (thinker / editor / edit_file). */
const framedPanelClass = (maxHeight: string) =>
  `mt-2 flex ${maxHeight} w-full min-h-0 flex-col overflow-hidden rounded-xl bg-foreground/[0.03] dark:bg-white/[0.04]`;

/** Header strip above a panel body (task/question context). */
const PANEL_HEADER_CLASS =
  "shrink-0 border-b border-border/70 px-3.5 py-2.5 dark:border-white/10";

/** Scrollable body region shared by the headered panels. */
const PANEL_SCROLL_CLASS =
  "min-h-0 w-full min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3.5 py-2.5";

/** The small uppercase label above a panel section (Question, Input, ...). */
function PanelLabel({
  children,
  className = "mb-1",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <p
      className={`${className} text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground`}
    >
      {children}
    </p>
  );
}

/**
 * The brief Nova handed the sub-agent: the task for the Editor and the
 * Sandbox, the topic for Research, the question for the Thinker.
 */
function delegationBrief(activity: ToolActivity): string {
  const args = parseToolArgs(activity);
  switch (activity.name) {
    case "research_web":
      return trimmedArg(args, "topic");
    case "thinker":
      return trimmedArg(args, "question");
    default:
      return trimmedArg(args, "task");
  }
}

/**
 * The brief at the top of a delegation panel, as plain text: what Nova
 * handed the sub-agent. The panel's one-line header already says who it
 * went to and shows the brief truncated, so the panel simply shows it in
 * full - no label, no heading. A long brief clamps to a few lines with a
 * Show more toggle, so a wall of task text never buries the work below it.
 */
function DelegationBrief({ activity }: { activity: ToolActivity }) {
  const [expanded, setExpanded] = useState(false);
  const brief = delegationBrief(activity);
  if (!brief) return null;
  const longBrief = brief.length > 220;
  return (
    <div className="shrink-0 px-3.5 pt-2.5" data-testid="delegation-brief">
      {/* The expanded text scrolls inside its own bounded region: this
          header sits above the panel body in a max-height frame, so an
          unbounded brief would push the result (and the Show less
          toggle below) out of the frame entirely. The bound is always
          present; collapsed, the clamped text is far shorter than it. */}
      <div className="max-h-48 overflow-y-auto">
        <p
          className={`break-words whitespace-pre-wrap text-sm leading-6 text-muted-foreground ${
            longBrief && !expanded ? "line-clamp-3" : ""
          }`}
        >
          {brief}
        </p>
      </div>
      {longBrief ? (
        <button
          type="button"
          onClick={() => setExpanded(previous => !previous)}
          aria-expanded={expanded}
          className="mt-1 flex items-center gap-1 text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground transition-opacity hover:opacity-80"
        >
          {expanded ? "Show less" : "Show more"}
          <ChevronDown
            className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      ) : null}
    </div>
  );
}

/** Settled failure body of a panel: the real reason, in red. */
function FailedDetail({
  activity,
  fallback,
}: {
  activity: ToolActivity;
  fallback: string;
}) {
  return (
    <p className="break-words text-sm leading-6 text-red-600 dark:text-red-400">
      {activity.detail || activity.summary || fallback}
    </p>
  );
}

/** Monospace block for code/expressions inside a panel. */
function MonoPre({
  children,
  failed,
}: {
  children: React.ReactNode;
  failed?: boolean;
}) {
  return (
    <pre
      className={`max-w-full overflow-x-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 ${
        failed ? "text-red-600 dark:text-red-400" : "text-foreground"
      }`}
    >
      {children}
    </pre>
  );
}

/** Quiet note when a settled panel has no detail left, only the summary. */
function SummaryNote({
  activity,
  fallback,
}: {
  activity: ToolActivity;
  fallback: string;
}) {
  return (
    <p className="text-xs text-muted-foreground">
      {activity.summary || fallback}
    </p>
  );
}

// Keep panels mounted beyond the 220ms CSS exit animation.
const COLLAPSE_ANIM_MS = 260;

function useCollapsiblePhase(open: boolean): "open" | "closing" | "closed" {
  const [phase, setPhase] = useState<"open" | "closing" | "closed">(
    open ? "open" : "closed"
  );
  const wasOpen = useRef(open);
  const timerRef = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    if (open) {
      setPhase("open");
    } else if (wasOpen.current) {
      setPhase("closing");
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        setPhase("closed");
      }, COLLAPSE_ANIM_MS);
    }
    wasOpen.current = open;
    return () => window.clearTimeout(timerRef.current);
  }, [open]);

  return phase;
}

/**
 * The collapsible shell every panel-style activity renders through: a
 * one-line header that toggles an optional detail panel beneath it. Panels
 * start open so their content is readable without a tap; the caller can still
 * force a different initial state with `startOpen`.
 */
function CollapsibleToolPanel({
  testId,
  panelTestId,
  activity,
  panelClassName,
  startOpen,
  children,
}: {
  testId: string;
  panelTestId: string;
  activity: ToolActivity;
  panelClassName: string;
  /**
   * Override the initial open state. Defaults to "open while the call runs".
   * A settled generate_image passes true so its picture stays visible without
   * a tap, which is the whole point of the panel.
   */
  startOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(startOpen ?? true);
  const phase = useCollapsiblePhase(open);
  return (
    <div data-testid={testId} className="flex w-full min-w-0 flex-col">
      <button
        type="button"
        onClick={() => setOpen(previous => !previous)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1 text-start transition-opacity hover:opacity-80"
      >
        <ToolActivityLine activity={activity} />
        <ChevronDown
          className={`size-3 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {phase !== "closed" && (
        <div
          inert={!open}
          aria-hidden={!open}
          className={`tool-panel-anim${phase === "closing" ? " tool-panel-anim-closing" : ""}`}
        >
          <div className="tool-panel-anim-clip">
            <div data-testid={panelTestId} className={panelClassName}>
              {children}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Live body while a sub-agent works: the append-only progress log once notes
 * have streamed, otherwise the latest detail note (or the given fallback).
 */
function RunningProgress({
  activity,
  fallback,
}: {
  activity: ToolActivity;
  fallback: string;
}) {
  const log = activity.progressLog;
  if (log && log.length > 0) return <ProgressLog log={log} />;
  return <LiveNote>{activity.detail || fallback}</LiveNote>;
}

/** Whether a step is a shell command (run_command / run_bash). */
function isShellToolActivity(activity: ToolActivity): boolean {
  return activity.name === "run_command" || activity.name === "run_bash";
}

/** The full command behind a run_command / run_bash / browse row, if any. */
function fullCommand(activity: ToolActivity): string {
  const args = parseToolArgs(activity);
  return trimmedArg(args, "command");
}

/**
 * A plain (non-panel) step row. Most steps are just their one-liner, but a
 * step that ran a command or produced detail gets a chevron: tapping it
 * reveals the full command / output in mono, instead of the truncated
 * preview the one-liner shows. Failed steps already carry their reason
 * inline (see ToolActivityLine), so this panel is for the details behind
 * a finished step. Other steps start open so the work is visible without a
 * tap; a shell command is open only while it runs and collapses once it ends.
 */
function PlainToolActivity({ activity }: { activity: ToolActivity }) {
  const shell = isShellToolActivity(activity);
  const running = activity.state === "running";
  // A shell command stays open while it runs, then collapses the moment its
  // result lands. One that is already settled (a reloaded chat) starts closed.
  const [open, setOpen] = useState(shell ? running : true);
  const phase = useCollapsiblePhase(open);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (!shell) return;
    if (running) {
      wasRunning.current = true;
      setOpen(true);
    } else if (wasRunning.current) {
      wasRunning.current = false;
      setOpen(false);
    }
  }, [shell, running]);
  const command = fullCommand(activity);
  const detail = (activity.detail || "").trim();
  const hasPanel = Boolean(command || detail);
  if (!hasPanel) return <ToolActivityLine activity={activity} />;
  return (
    <div
      data-testid="plain-tool-activity"
      className="flex w-full min-w-0 flex-col"
    >
      <button
        type="button"
        onClick={() => setOpen(previous => !previous)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1 text-start transition-opacity hover:opacity-80"
      >
        <ToolActivityLine activity={activity} />
        <ChevronDown
          className={`size-3 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {phase !== "closed" && (
        <div
          inert={!open}
          aria-hidden={!open}
          data-testid="plain-tool-detail"
          className={`tool-panel-anim${phase === "closing" ? " tool-panel-anim-closing" : ""} mt-1.5 w-full min-w-0`}
        >
          <div className="tool-panel-anim-body">
            <div className="max-h-64 w-full min-w-0 overflow-x-hidden overflow-y-auto rounded-lg bg-foreground/[0.03] px-3 py-2 dark:bg-white/[0.04]">
              {command && (
                <div className="min-w-0">
                  <PanelLabel className="mb-0.5">Command</PanelLabel>
                  <MonoPre>{command}</MonoPre>
                </div>
              )}
              {detail && (
                <div className={command ? "mt-2 min-w-0" : "min-w-0"}>
                  <PanelLabel className="mb-0.5">Output</PanelLabel>
                  <MonoPre failed={activity.state === "failed"}>
                    {detail}
                  </MonoPre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One row of a tool run: a panel for the specialists, a one-liner otherwise.
 * An Editor row carries the tool calls the Editor made while it worked, so
 * they render inside its panel instead of as loose rows after it.
 */
function ActivityRow({
  activity,
  editorSteps,
}: {
  activity: ToolActivity;
  editorSteps?: ToolActivity[];
}) {
  return isPanelToolActivity(activity.name) ? (
    <ToolActivityPanel activity={activity} editorSteps={editorSteps} />
  ) : (
    <PlainToolActivity activity={activity} />
  );
}

/**
 * Whether an activity is an Editor delegation (legacy rows use code_task).
 */
function isEditorActivity(activity: ToolActivity): boolean {
  return activity.name === "editor" || activity.name === "code_task";
}

/** One display unit: a step on its own, or an Editor delegation plus the
 * tool calls the Editor made while it worked. */
type ActivityGroup = {
  activity: ToolActivity;
  editorSteps: ToolActivity[];
};

/**
 * Folds a flat activity list into display units. The Editor is the one
 * specialist that calls tools itself, so the steps it made right after its
 * delegation row belong to that row - brief, steps, then result in one
 * place - instead of trailing after it as loose rows. Grouping first, and
 * slicing/filtering by group afterwards, keeps an Editor and its steps
 * together when a run shows only recent steps or pins its failures.
 */
function groupActivities(activities: ToolActivity[]): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  for (let index = 0; index < activities.length; index += 1) {
    const activity = activities[index];
    if (isEditorActivity(activity)) {
      const editorSteps: ToolActivity[] = [];
      while (
        index + 1 < activities.length &&
        isEditorStep(activities[index + 1], activity)
      ) {
        index += 1;
        editorSteps.push(activities[index]);
      }
      groups.push({ activity, editorSteps });
    } else {
      groups.push({ activity, editorSteps: [] });
    }
  }
  return groups;
}

/**
 * Whether `candidate` is one of `editor`'s own steps. New rows carry the
 * server-stamped `owner: "coding-specialist"`; rows persisted before that
 * stamp existed have no owner, but their ids are still namespaced under
 * the delegation call (`<editor call id>:<step id>` - the only producer
 * that mints colon-namespaced ids), so they group too instead of
 * rendering as loose Nova rows.
 */
function isEditorStep(candidate: ToolActivity, editor: ToolActivity): boolean {
  return (
    candidate.owner === "coding-specialist" ||
    candidate.id.startsWith(`${editor.id}:`)
  );
}

/** Renders display units as rows: an Editor unit carries its steps. */
function GroupedRows({ groups }: { groups: ActivityGroup[] }) {
  return (
    <>
      {groups.map(group => (
        <ActivityRow
          key={group.activity.id}
          activity={group.activity}
          editorSteps={
            isEditorActivity(group.activity) ? group.editorSteps : undefined
          }
        />
      ))}
    </>
  );
}

/**
 * Renders a run's steps as plain rows, with each Editor's own tool calls
 * gathered into its panel. Every other step, Nova's or a specialist's,
 * stays a plain row in order.
 */
function OwnerGroupedRows({ activities }: { activities: ToolActivity[] }) {
  return <GroupedRows groups={groupActivities(activities)} />;
}

/* ------------------------------------------------------------------ *
 * Components
 * ------------------------------------------------------------------ */

/**
 * The append-only live log of a running sub-agent's process: every progress
 * note the backend streamed while the specialist worked, oldest first, with
 * the latest line spinning. Auto-scrolls to the newest line so the user can
 * watch the process happen instead of a single "working..." line.
 */
function ProgressLog({ log }: { log: string[] }) {
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Only the log scrolls. scrollIntoView() walks every scrollable ancestor,
    // including the chat viewport, so a new progress line yanked the whole
    // conversation away from the newest message (and set the "user scrolled
    // up" flag, which stopped the chat following the run).
    scrollPanelToBottom(logRef.current);
  }, [log.length]);
  return (
    <div
      ref={logRef}
      data-testid="progress-log"
      className="flex max-h-40 min-w-0 flex-col gap-1.5 overflow-y-auto overscroll-contain"
    >
      {log.map((line, index) => {
        const latest = index === log.length - 1;
        return (
          <p
            key={index}
            className={
              latest
                ? "flex min-w-0 items-center gap-2 text-xs font-medium text-amber-600 dark:text-amber-400"
                : "min-w-0 break-words text-xs leading-5 text-muted-foreground"
            }
          >
            <span className="min-w-0 break-words">{line}</span>
          </p>
        );
      })}
    </div>
  );
}

/**
 * Whether a tool activity names who made the call. Only rows the server
 * stamps carry `owner` today - the Editor specialist's own steps
 * (`coding-specialist`); every other row derives its actor from the tool
 * name client-side (see toolActivityActor). Rows with no owner and a
 * non-delegation name read as Nova's own calls.
 */
export function isOwnerTagged(activity: ToolActivity): boolean {
  return activity.owner !== undefined;
}

/**
 * Display label for who made a tool call. Nova's own calls render no badge
 * (they are the default voice of the thread); every sub-agent is named.
 */
export function toolOwnerLabel(activity: ToolActivity): string | null {
  switch (activity.owner) {
    case "coding-specialist":
      return "Editor (sub-agent)";
    case "research-agent":
      return "Research (sub-agent)";
    case "thinker-agent":
      return "Thinker (sub-agent)";
    case "vm-agent":
      return "Subagent";
    case "nova":
    case undefined:
      return null;
    default:
      return null;
  }
}

/** True for activities that were delegated to a sub-agent. */
export function isSubagentActivity(activity: ToolActivity): boolean {
  return toolOwnerLabel(activity) !== null;
}

/**
 * One-line rendering for a tool call, e.g. "Read File notes.txt".
 * Args arrive as a raw JSON string in activity.args.arguments.
 *
 * Labels are written for the chat reader, not the model: every tool name
 * the server can emit has a plain-English label here, raw shell commands
 * are previewed by program instead of dumped mid-quote, and an unknown
 * name still reads as words ("Wake Sandbox") instead of the snake_case
 * identifier the model called ("wake_sandbox") - the full command and any
 * failure reason are one tap away on the row, not crammed into the line.
 */
export function toolLineText(activity: ToolActivity): string {
  const args = parseToolArgs(activity);
  const s = (key: string) => trimmedArg(args, key);
  const topic = s("topic");
  const name = s("name"),
    file = s("file"),
    folder = s("folder");
  const newName = s("new_name"),
    parent = s("parent"),
    task = s("task"),
    text = s("text");
  // Specialist tool calls arrive structured (args.path / args.command) and
  // are namespaced under their editor call, so the raw-arguments fallback
  // still applies when only a truncated JSON survived.
  const path = s("path"),
    command = s("command");
  const brief = (value: string, max = 60) =>
    value.length > max ? `${value.slice(0, max - 1)}…` : value;
  // A shell command is code, not a label: a 200-character
  // `python3 -c "from pathlib import Path; …"` truncated at 60 chars
  // reads as broken text and tells the user nothing they can act on.
  // Short commands ("npm test", "ls") read fine in full; long ones are
  // previewed by the program that ran, and the full command sits behind
  // the row's chevron.
  const commandPreview = (value: string): string => {
    const flat = value.replace(/\s+/g, " ").trim();
    if (!flat) return "";
    if (flat.length <= 32) return flat;
    const program = flat.split(" ")[0]?.replace(/^.*\//, "") ?? "";
    return program || brief(flat, 32);
  };
  const withArg = (label: string, arg: string) =>
    arg ? `${label} ${arg}` : label;
  switch (activity.name) {
    case "list_files":
      return "List Files";
    case "write_file":
      return withArg("Write File", path || name);
    case "run_command":
    case "run_bash": {
      const preview = commandPreview(command);
      return preview ? `Run Command: ${preview}` : "Run Command";
    }
    case "list_workspace":
      return "List Files";
    case "create_file":
      return withArg("Create File", name);
    case "read_file":
      // The editor specialist passes workspace paths (args.path) while the
      // main agent passes file refs (args.file); both render the same way.
      return withArg("Read File", file || path);
    case "request_connector_connection":
      return "Request Connector Connection";
    case "preview_file":
      return withArg("Preview File", file || path);
    case "edit_file":
      return withArg("Edit File", file || path);
    case "generate_image":
      return "Generate Image";
    case "generate_presentation":
      return withArg("Generate Presentation", s("title"));
    case "edit_presentation":
      return "Edit Presentation";
    case "export_presentation":
      return "Export Presentation";
    case "create_plan":
      return "Create Plan";
    case "edit_plan":
      return "Edit Plan";
    case "start_planning":
      return "Start Planning";
    case "start_build":
      return "Start Building";
    case "rename_file":
      return `Rename File ${file} → ${newName}`.trim();
    case "move_file":
      return `Move File ${file} → ${folder}`.trim();
    case "delete_file":
      return withArg("Delete File", file);
    case "create_folder":
      return withArg("Create Folder", name);
    case "rename_folder":
      return `Rename Folder ${folder} → ${newName}`.trim();
    case "move_folder":
      return `Move Folder ${folder} → ${parent}`.trim();
    case "delete_folder":
      return withArg("Delete Folder", folder);
    case "send_telegram_message":
    case "send_progress_update":
      return text
        ? `${activity.name === "send_progress_update" ? "Send Progress Update" : "Send Telegram Message"}: ${brief(text)}`
        : activity.name === "send_progress_update"
          ? "Send Progress Update"
          : "Send Telegram Message";
    case "present_file":
      return withArg("Show File", file);
    case "run_vm_task":
      return task ? `Subagent: ${brief(task)}` : "Subagent";
    case "research_web":
      return topic ? `Deep Research: ${brief(topic)}` : "Deep Research";
    case "thinker": {
      const question = s("question");
      return question ? `Thinker: ${brief(question)}` : "Thinker";
    }
    case "editor":
    case "code_task": // legacy rows from before the rename
      return task ? `Editor: ${brief(task)}` : "Editor";
    case "solve_equation": {
      const expression = s("equation");
      return expression ? `Solve: ${brief(expression)}` : "Solve";
    }
    case "thinking":
      return "Thinking";
    case "follow_up":
      return "Suggested Follow-ups";
    case "browse": {
      const browseCommand = s("command");
      return browseCommand ? `Browse: ${brief(browseCommand)}` : "Browse";
    }
    case "wake_sandbox":
      return "Wake Workspace";
    case "preparing_next_turn":
      // The background preparer sub-agent (server/agentsInit.ts): after a
      // turn that touched the workspace it refreshes AGENTS.md so the next
      // session starts oriented. Named as a sub-agent here - it has no owner
      // block (it is one activity, not a stretch of steps), so the line
      // itself carries who ran it.
      return "Preparer (sub-agent): Refresh Workspace Instructions";
    case "read_memory":
      return "Read Memory";
    case "search_memories":
      return s("query")
        ? `Search Memories: ${brief(s("query"))}`
        : "Search Memories";
    case "save_memory":
      return "Save Memory";
    case "delete_memory":
      return "Delete Memory";
    case "read_skill":
      return withArg("Read Skill", name);
    case "set_env_var":
      return withArg("Set Environment Variable", name);
    case "set_communication_style":
      return "Save Communication Style";
    case "set_personalisation":
      return "Save Personalisation";
    case "deploy_website":
      return withArg("Deploy Website", s("directory"));
    case "delete_website":
      return "Delete Website";
    case "create_project_template":
      return withArg("Create Project", name);
    case "report_goal":
      return "Report Goal";
    case "request_purchase":
      return withArg("Request Purchase", s("item"));
    case "send_agent_email":
      return withArg("Send Email", s("to") || s("subject"));
    case "accept_own_coding":
      return "Accept Own Coding";
    case "list_connector_tools":
      return "List Connector Tools";
    case "use_connector_tool":
      return withArg("Run Connector Tool", s("tool"));
    case "end_turn":
      return "Finish Turn";
    default: {
      // Connector and future tools have no bespoke label yet: render the
      // identifier as words, and append the operation when one was passed
      // ("GitHub: search repositories") so the row still says what happened.
      const words = activity.name
        .split("_")
        .filter(Boolean)
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");
      const operation = s("operation");
      return operation
        ? `${words}: ${brief(operation.replace(/_/g, " "))}`
        : words;
    }
  }
}

export function ToolActivityLine({ activity }: { activity: ToolActivity }) {
  const StatusIcon = activity.state === "completed" ? CheckCircle2 : XCircle;
  // Both settled outcomes sit in the quiet resting tone - a tick for a step
  // that did its job, a cross for one that did not. A failure is recorded in
  // the icon alone: a whole red row plus the error text under it reads as an
  // incident for something the agent simply recovers from.
  const stateClass =
    activity.state === "completed"
      ? "text-emerald-600 dark:text-emerald-400"
      : "text-muted-foreground";
  // A tool that is still running is the one thing worth reading at a glance
  // while Nova works, so it gets the same bright text as an actual reply
  // instead of the muted tone settled rows keep.
  const textClass =
    activity.state === "running"
      ? "text-foreground"
      : "text-muted-foreground dark:text-muted-foreground";
  const line = toolLineText(activity);
  return (
    <div
      data-testid="tool-activity-line"
      title={line}
      className={`flex min-w-0 flex-col px-1 text-[13px] font-medium leading-5 ${textClass}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {activity.state === "running" ? (
          <WorkingAnimation size={30} />
        ) : (
          <StatusIcon className={`size-3.5 shrink-0 ${stateClass}`} />
        )}
        <span className="min-w-0 truncate">{line}</span>
      </span>
    </div>
  );
}

/**
 * Container class for a tool activity's chat-list chip. A running tool - the
 * one Nova is doing right now - gets a clearly visible card so it reads as
 * "happening" instead of blending into the background; once it settles
 * (completed/failed) it steps back to the quieter resting style.
 */
export function toolChipContainerClass(
  activity: ToolActivity,
  variant: "line" | "panel"
): string {
  const base =
    variant === "panel"
      ? "flex w-full min-w-0 flex-col border border-s-2 border-s-primary/60 px-3 py-2 shadow-sm"
      : "flex min-w-0 items-center gap-1 border px-3 py-1.5 shadow-sm";
  const tone =
    activity.state === "running"
      ? "border-foreground/[0.18] bg-card/80 dark:border-white/25 dark:bg-white/[0.10]"
      : "border-foreground/[0.10] bg-card/60 dark:border-white/10 dark:bg-white/[0.04]";
  return `${base} ${tone}`;
}

/** Scroll a panel to its bottom edge; a null ref (unmounted) is a no-op. */
export function scrollPanelToBottom(el: HTMLElement | null): void {
  if (el) el.scrollTop = el.scrollHeight;
}

/**
 * thinking blocks: the private reasoning a reasoning-capable model streams
 * before its answer (reasoning_content), as a collapsible panel like the
 * research and editor blocks. While the model thinks it starts open with
 * the live reasoning text; when the round settles it collapses so the
 * answer leads, and expands again for the full reasoning on demand.
 */
export function ThinkingToolActivity({ activity }: { activity: ToolActivity }) {
  const running = activity.state === "running";
  const [open, setOpen] = useState(running);
  const phase = useCollapsiblePhase(open);
  const detailRef = useRef<HTMLDivElement>(null);
  // Collapse when the round settles so the finished answer leads the panel.
  useEffect(() => {
    if (activity.state !== "running") setOpen(false);
  }, [activity.state]);
  // Follow the live stream: each new reasoning chunk lands at the panel's
  // bottom, so while the model thinks keep it scrolled to show the newest
  // text. A settled panel stays put when re-opened for reading.
  useEffect(() => {
    if (running && open && phase === "open")
      scrollPanelToBottom(detailRef.current);
  }, [running, open, phase, activity.detail]);
  return (
    <div
      data-testid="thinking-tool-activity"
      className="flex w-full min-w-0 flex-col"
    >
      <button
        type="button"
        onClick={() => setOpen(previous => !previous)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1 text-start transition-opacity hover:opacity-80"
      >
        <span
          data-testid="thinking-tool-activity-line"
          className="flex min-w-0 items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground dark:text-muted-foreground"
        >
          {running ? (
            <WorkingAnimation size={30} />
          ) : (
            <CheckCircle2 className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
          )}
          <span className="min-w-0 truncate italic">Thinking</span>
        </span>
        <ChevronDown
          className={`size-3 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {phase !== "closed" && (
        <div
          inert={!open}
          aria-hidden={!open}
          className={`tool-panel-anim${phase === "closing" ? " tool-panel-anim-closing" : ""}`}
        >
          <div className="tool-panel-anim-body">
            <div
              ref={detailRef}
              data-testid="thinking-detail-panel"
              className="mt-2 max-h-72 w-full min-w-0 overflow-x-hidden overflow-y-auto rounded-xl border border-border/70 bg-background/70 px-3.5 py-3 shadow-inner dark:border-white/10"
            >
              <MarkdownDetail
                detail={activity.detail}
                fallback={<LiveNote>The model is thinking…</LiveNote>}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function FilePreviewToolActivity({
  activity,
}: {
  activity: ToolActivity;
}) {
  const [showPath, setShowPath] = useState(false);
  const phase = useCollapsiblePhase(showPath);
  const [showFull, setShowFull] = useState(false);
  const [loadedFile, setLoadedFile] = useState<{
    id: number;
    content: string;
    mimeType: string;
    truncated: boolean;
  } | null>(null);
  const [loadError, setLoadError] = useState("");
  const preview = activity.preview;
  const args = parseToolArgs(activity);
  useEffect(() => {
    setLoadedFile(null);
    setLoadError("");
    if (!preview || preview.content || !preview.fileId) return;
    const controller = new AbortController();
    void fetch(`/api/workspace/files/${preview.fileId}/preview`, {
      credentials: "include",
      signal: controller.signal,
    })
      .then(async response => {
        const body = (await response.json().catch(() => null)) as {
          content?: unknown;
          mimeType?: unknown;
          truncated?: unknown;
          error?: unknown;
        } | null;
        if (
          !response.ok ||
          typeof body?.content !== "string" ||
          typeof body.mimeType !== "string"
        )
          throw new Error(
            typeof body?.error === "string"
              ? body.error
              : "The current file could not be loaded."
          );
        setLoadedFile({
          id: preview.fileId!,
          content: body.content,
          mimeType: body.mimeType,
          truncated: body.truncated === true,
        });
      })
      .catch(error => {
        if (!controller.signal.aborted)
          setLoadError(
            error instanceof Error
              ? error.message
              : "The current file could not be loaded."
          );
      });
    return () => controller.abort();
  }, [preview?.fileId, preview?.content]);
  const content =
    preview?.content ||
    (preview?.fileId && preview.fileId === loadedFile?.id
      ? loadedFile.content
      : "");
  const mimeType = preview?.content
    ? preview.mimeType
    : (loadedFile?.mimeType ?? preview?.mimeType);
  const truncated = preview?.content
    ? preview.truncated
    : (loadedFile?.truncated ?? preview?.truncated);
  const loadingCurrentFile = Boolean(
    preview &&
      !preview.content &&
      preview.fileId &&
      loadedFile?.id !== preview.fileId &&
      !loadError
  );
  const image = Boolean(
    mimeType?.startsWith("image/") &&
      /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(content)
  );
  const visibleText = preview
    ? showFull
      ? content
      : content.slice(0, 1800)
    : "";

  return (
    <div
      data-testid="file-preview-panel"
      className="mt-2 w-full min-w-0 overflow-hidden rounded-xl bg-foreground/[0.03] dark:bg-white/[0.04]"
    >
      <button
        type="button"
        onClick={() => setShowPath(value => !value)}
        aria-expanded={showPath}
        className="block w-full truncate border-b border-border/70 px-3.5 py-2.5 text-left text-sm font-semibold text-foreground hover:text-primary"
      >
        {preview?.name || trimmedArg(args, "file") || "File preview"}
      </button>
      {phase !== "closed" && (
        <div
          inert={!showPath}
          aria-hidden={!showPath}
          className={`tool-panel-anim${phase === "closing" ? " tool-panel-anim-closing" : ""}`}
        >
          <div className="tool-panel-anim-body">
            <div
              data-testid="file-preview-path"
              className="break-all border-b border-border/70 px-3.5 py-2 text-xs text-muted-foreground"
            >
              {preview?.path ?? "Path unavailable"}
            </div>
          </div>
        </div>
      )}
      {activity.state === "running" ? (
        <div className="px-3.5 py-3">
          <LiveNote>Preparing file preview…</LiveNote>
        </div>
      ) : preview ? (
        <div className="px-3.5 py-3">
          {loadingCurrentFile && (
            <p className="mb-2 text-xs text-muted-foreground">
              Loading current file contents…
            </p>
          )}
          {loadError && (
            <p role="alert" className="mb-2 text-xs text-destructive">
              {loadError}
            </p>
          )}
          {!image && content.length > 0 && (
            <button
              type="button"
              onClick={() => setShowFull(value => !value)}
              aria-expanded={showFull}
              className="mb-2 text-xs font-medium text-primary hover:underline"
            >
              {showFull ? "Show preview" : "Show full contents"}
            </button>
          )}
          <div
            data-testid="file-preview-content"
            className="max-h-80 overflow-auto rounded-lg bg-background/70 p-3"
          >
            {image ? (
              <img
                src={content}
                alt={preview.name}
                className="max-h-72 max-w-full object-contain"
              />
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-5">
                {visibleText}
              </pre>
            )}
            {truncated && (
              <p className="mt-2 text-xs text-muted-foreground">
                Preview truncated to fit. The complete file remains in the
                workspace.
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="px-3.5 py-3">
          <FailedDetail
            activity={activity}
            fallback="File preview unavailable."
          />
        </div>
      )}
    </div>
  );
}

const CONNECTORS = {
  github: { label: "GitHub", Icon: Github },
  gmail: { label: "Gmail", Icon: Mail },
  vercel: { label: "Vercel", Icon: Rocket },
};

export function ConnectorsRequestToolActivity({
  activity,
}: {
  activity: ToolActivity;
}) {
  const request = activity.connectorsRequest;
  const utils = trpc.useUtils();
  const status = trpc.composio.status.useQuery(undefined, {
    enabled: !!request,
    retry: false,
    refetchInterval: 60_000,
  });
  const [pending, setPending] = useState<keyof typeof CONNECTORS | null>(null);
  const authTab = useRef<Window | null>(null);
  const [authUrls, setAuthUrls] = useState<
    Partial<Record<keyof typeof CONNECTORS, string>>
  >({});
  const connect = trpc.composio.connect.useMutation({
    onSuccess: async (result, { toolkit }) => {
      const tab = authTab.current;
      if (tab && !tab.closed) {
        tab.location.href = result.redirectUrl;
      } else {
        window.open(result.redirectUrl, "_blank", "noopener");
      }
      setAuthUrls(urls => ({ ...urls, [toolkit]: result.redirectUrl }));
      await utils.composio.status.invalidate();
    },
    onError: () => authTab.current?.close(),
    onSettled: () => {
      authTab.current = null;
      setPending(null);
    },
  });

  if (!request) return <ToolActivityLine activity={activity} />;
  return (
    <div
      data-testid="connector-request-panel"
      className="mt-2 w-full min-w-0 rounded-xl border bg-foreground/[0.03] text-sm dark:bg-white/[0.04]"
    >
      <div className="px-3.5 py-2.5">
        <p className="font-semibold">Nova needs account access</p>
        {request.reason && (
          <p className="mt-1 break-words text-muted-foreground">
            {request.reason}
          </p>
        )}
      </div>
      {status.isLoading ? (
        <p className="px-3.5 pb-3 text-xs text-muted-foreground">
          Checking connection status…
        </p>
      ) : (
        request.toolkits.map(toolkit => {
          const { Icon, label } = CONNECTORS[toolkit];
          const entry = status.data?.toolkits?.[toolkit];
          const statusFailed = status.isError || entry?.status === "error";
          const authUrl = authUrls[toolkit];
          const connected =
            entry?.connected &&
            entry.status === "active" &&
            entry.needsReauth !== true;
          const expired =
            entry?.status === "expired" || entry?.needsReauth === true;
          return (
            <div
              key={toolkit}
              className="flex flex-wrap items-center gap-2 border-t px-3.5 py-2.5"
            >
              <span className="mr-auto inline-flex items-center gap-2">
                <Icon size={16} />
                {label}
              </span>
              {statusFailed ? (
                <>
                  <span className="text-xs text-muted-foreground">
                    Couldn&apos;t check the connection status.
                  </span>
                  <button
                    type="button"
                    className="rounded-lg bg-secondary px-3 py-1.5 text-xs font-semibold text-secondary-foreground hover:bg-secondary/80"
                    onClick={() => void status.refetch()}
                  >
                    Retry
                  </button>
                </>
              ) : connected ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 size={14} />
                  Connected
                </span>
              ) : (
                <button
                  type="button"
                  className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
                  disabled={connect.isPending}
                  onClick={() => {
                    const tab = window.open("about:blank", "_blank");
                    if (tab) tab.opener = null;
                    authTab.current = tab;
                    setPending(toolkit);
                    connect.mutate({ toolkit });
                  }}
                >
                  {pending === toolkit && (
                    <Loader2 size={14} className="animate-spin" />
                  )}
                  {expired ? "Reconnect" : "Connect"} {label}
                </button>
              )}
              {authUrl && !connected && (
                <p className="w-full text-xs text-muted-foreground">
                  If the tab did not open,{" "}
                  <a
                    href={authUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    open the authorization page
                  </a>
                  .
                </p>
              )}
            </div>
          );
        })
      )}
      {connect.error && (
        <p role="alert" className="px-3.5 pb-3 text-xs text-destructive">
          {connect.error.message}
        </p>
      )}
    </div>
  );
}

/**
 * Panel-style activities, mapped to the component that renders them. Keeping
 * one table means the "is this a panel?" check and the "which panel?"
 * dispatch below can never drift apart. `code_task` is the legacy name for
 * `editor`; `thinking` uses the generic reasoning panel.
 */
const PANEL_COMPONENTS: Record<
  string,
  React.ComponentType<{
    activity: ToolActivity;
    editorSteps?: ToolActivity[];
  }>
> = {
  editor: CodeTaskToolActivity,
  code_task: CodeTaskToolActivity,
  research_web: ResearchToolActivity,
  thinker: ThinkerToolActivity,
  run_vm_task: VmTaskToolActivity,
  thinking: ThinkingToolActivity,
  solve_equation: SolveEquationToolActivity,
  edit_file: EditFileToolActivity,
  generate_image: GeneratedImageToolActivity,
  preview_file: FilePreviewToolActivity,
  request_connector_connection: ConnectorsRequestToolActivity,
};

/**
 * Whether an activity renders as an expandable panel rather than a one-line
 * chip: the sub-agent specialists, the model's thinking blocks, the equation
 * solver, edit_file, generate_image, preview_file, and request_connector_connection.
 */
export function isPanelToolActivity(name: string): boolean {
  return Object.hasOwn(PANEL_COMPONENTS, name);
}

/**
 * Renders the matching panel component for a panel-style activity.
 * `editorSteps` are the tool calls the Editor made under this delegation;
 * only the Editor panel reads them.
 */
export function ToolActivityPanel({
  activity,
  editorSteps,
}: {
  activity: ToolActivity;
  editorSteps?: ToolActivity[];
}) {
  const Panel = PANEL_COMPONENTS[activity.name] ?? ThinkingToolActivity;
  return <Panel activity={activity} editorSteps={editorSteps} />;
}

/**
 * run_vm_task calls get the same handoff treatment as the other
 * specialists: Nova hands a hands-on task to the Sandbox sub-agent, whose
 * steps stream inside the panel while it runs; once it settles the panel
 * holds what it reported back (or why it failed). Before this panel the
 * delegation rendered as a bare one-liner with its result buried in a
 * generic detail expander - the only specialist with no visible handoff.
 */
export function VmTaskToolActivity({ activity }: { activity: ToolActivity }) {
  const running = activity.state === "running";
  return (
    <CollapsibleToolPanel
      testId="vm-task-tool-activity"
      panelTestId="vm-task-detail-panel"
      activity={activity}
      panelClassName={framedPanelClass("max-h-80")}
    >
      <DelegationBrief activity={activity} />
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-2.5">
        {running ? (
          <RunningProgress
            activity={activity}
            fallback="The sandbox sub-agent is starting the task…"
          />
        ) : activity.state === "failed" ? (
          <FailedDetail
            activity={activity}
            fallback="The sandbox task failed."
          />
        ) : activity.detail ? (
          <MarkdownDetail detail={activity.detail} fallback="Done." />
        ) : (
          <SummaryNote
            activity={activity}
            fallback="The sandbox task finished."
          />
        )}
      </div>
    </CollapsibleToolPanel>
  );
}

/**
 * research_web calls get a dropdown instead of a plain one-liner: while the
 * Exa deep research runs, the panel streams the live progress notes; once it
 * finishes, the panel holds the full research report and source list the
 * researcher returned. It starts open while running so progress is visible.
 */
export function ResearchToolActivity({ activity }: { activity: ToolActivity }) {
  const running = activity.state === "running";
  return (
    <CollapsibleToolPanel
      testId="research-tool-activity"
      panelTestId="research-detail-panel"
      activity={activity}
      panelClassName={RESEARCH_PANEL_CLASS}
    >
      <DelegationBrief activity={activity} />
      <div className="px-3.5 py-2.5">
        {running ? (
          <RunningProgress
            activity={activity}
            fallback="Surfing the web, far and wide..."
          />
        ) : (
          <MarkdownDetail
            detail={activity.detail}
            fallback={
              activity.summary ||
              (activity.state === "failed"
                ? "The research failed."
                : "The research response is no longer available.")
            }
          />
        )}
      </div>
    </CollapsibleToolPanel>
  );
}

/**
 * The settled body of a thinker panel: the full analysis the sub-agent
 * returned (rendered as Markdown), the real failure reason when it went
 * down, or a note when the analysis is no longer persisted.
 */
export function ThinkerDetail({ activity }: { activity: ToolActivity }) {
  if (activity.state === "failed")
    return (
      <FailedDetail activity={activity} fallback="The thinker task failed." />
    );
  return (
    <MarkdownDetail
      detail={activity.detail}
      fallback={
        activity.summary || "The thinker's analysis is no longer available."
      }
    />
  );
}

/**
 * The context the main agent supplied alongside its question, as plain
 * text inside the panel under the brief (which already shows the question
 * in full). A long context is clamped to a few lines with a Show more/less
 * toggle so it never buries the analysis. Kept as its own export because
 * earlier rows and tests render it directly; the `question` prop is
 * accepted for compatibility and ignored - the brief owns the question now.
 */
export function ThinkerPromptHeader({
  question,
  context,
}: {
  question?: string;
  context: string;
}) {
  void question;
  const [expanded, setExpanded] = useState(false);
  if (!context) return null;
  const longContext = context.length > 160;
  return (
    <div className="shrink-0 px-3.5 pt-1.5">
      <p
        className={`break-words whitespace-pre-wrap text-xs leading-5 text-muted-foreground ${
          longContext && !expanded ? "line-clamp-3" : ""
        }`}
      >
        {context}
      </p>
      {longContext ? (
        <button
          type="button"
          onClick={() => setExpanded(previous => !previous)}
          aria-expanded={expanded}
          className="mt-1 flex items-center gap-1 text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground transition-opacity hover:opacity-80"
        >
          {expanded ? "Show less" : "Show more"}
          <ChevronDown
            className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      ) : null}
    </div>
  );
}

/**
 * thinker calls get the same dropdown treatment as the other specialists:
 * while the thinker works, its reasoning and then its analysis stream into
 * the panel as live text (the server publishes the accumulated text, like
 * Nova's own thinking block), so the user can watch it think in real time;
 * once it finishes, the panel holds the complete analysis it returned - the
 * reasoning, the trade-offs and the conclusions - rendered as Markdown. The
 * question and context it was handed sit in a header above that body. It
 * starts open while running so the process is visible.
 */
export function ThinkerToolActivity({ activity }: { activity: ToolActivity }) {
  const running = activity.state === "running";
  const args = parseToolArgs(activity);
  const context = trimmedArg(args, "context");
  const detailRef = useRef<HTMLDivElement>(null);
  // Follow the live stream to its newest text while the thinker runs, the
  // same way the thinking block does; a settled panel stays put when
  // re-opened for reading.
  useEffect(() => {
    if (running) scrollPanelToBottom(detailRef.current);
  }, [running, activity.detail]);
  return (
    <CollapsibleToolPanel
      testId="thinker-tool-activity"
      panelTestId="thinker-detail-panel"
      activity={activity}
      panelClassName={framedPanelClass("max-h-96")}
    >
      <DelegationBrief activity={activity} />
      <ThinkerPromptHeader context={context} />
      <div ref={detailRef} className={PANEL_SCROLL_CLASS}>
        {running ? (
          activity.detail ? (
            <div
              data-testid="thinker-live-stream"
              className="break-words whitespace-pre-wrap text-sm leading-6 text-foreground"
            >
              {activity.detail}
            </div>
          ) : (
            <RunningProgress
              activity={activity}
              fallback="The thinker sub-agent is reasoning through the question…"
            />
          )
        ) : (
          <ThinkerDetail activity={activity} />
        )}
      </div>
    </CollapsibleToolPanel>
  );
}

/**
 * editor calls (persisted as code_task before the rename) get the same
 * dropdown treatment as research_web, plus the Editor's own tool calls:
 * unlike the other specialists it works by calling tools, so the panel
 * lists each call it made - in order, as plain one-liners - between the
 * brief and the result. While it runs, the streamed progress notes show
 * instead; once it settles, the panel holds the steps, then the complete
 * code it returned (or the failure reason if it went down). It starts open
 * while running so the user sees what the editor is doing.
 */
export function CodeTaskToolActivity({
  activity,
  editorSteps = [],
}: {
  activity: ToolActivity;
  editorSteps?: ToolActivity[];
}) {
  const running = activity.state === "running";
  // The Editor's own calls, above whatever the outcome below them is.
  // Rendered through PlainToolActivity so a long command keeps its
  // expandable full text instead of collapsing to the program name in
  // the one-liner. Shown in every state - a settled panel whose result
  // detail is gone still has its steps to show.
  const steps =
    editorSteps.length > 0 ? (
      <div data-testid="editor-steps" className="mb-2.5 flex flex-col gap-1">
        {editorSteps.map(step => (
          <PlainToolActivity key={step.id} activity={step} />
        ))}
      </div>
    ) : null;
  return (
    <CollapsibleToolPanel
      testId="code-task-tool-activity"
      panelTestId="code-task-detail-panel"
      activity={activity}
      panelClassName={framedPanelClass("max-h-80")}
    >
      <DelegationBrief activity={activity} />
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-2.5">
        {steps}
        {running ? (
          <RunningProgress
            activity={activity}
            fallback="The editor is reading the task…"
          />
        ) : activity.state === "failed" ? (
          <FailedDetail
            activity={activity}
            fallback="The editor task failed."
          />
        ) : activity.detail ? (
          <MonoPre>{activity.detail}</MonoPre>
        ) : (
          <SummaryNote
            activity={activity}
            fallback="The specialist's code is no longer available."
          />
        )}
      </div>
    </CollapsibleToolPanel>
  );
}

/**
 * solve_equation calls get the same dropdown treatment as the specialists:
 * while the solver works it starts open with a live note, and once it settles
 * the panel shows exactly what went in (the expression Nova passed) and what
 * came out (the evaluated answer) - or the real parse error when it failed.
 */
export function SolveEquationToolActivity({
  activity,
}: {
  activity: ToolActivity;
}) {
  const equation = trimmedArg(parseToolArgs(activity), "equation");
  return (
    <CollapsibleToolPanel
      testId="solve-equation-tool-activity"
      panelTestId="solve-equation-detail-panel"
      activity={activity}
      panelClassName={SOLVE_EQUATION_PANEL_CLASS}
    >
      {activity.state === "running" ? (
        <LiveNote>Evaluating…</LiveNote>
      ) : (
        <SolveEquationDetail activity={activity} equation={equation} />
      )}
    </CollapsibleToolPanel>
  );
}

/** The settled (completed/failed) input/output body of the solver panel. */
export function SolveEquationDetail({
  activity,
  equation,
}: {
  activity: ToolActivity;
  equation: string;
}) {
  return (
    <>
      {equation && (
        <div className="min-w-0">
          <PanelLabel className="mb-0.5">Input</PanelLabel>
          <MonoPre>{equation}</MonoPre>
        </div>
      )}
      <div className="min-w-0">
        <PanelLabel className="mb-0.5">Output</PanelLabel>
        {activity.state === "failed" ? (
          <MonoPre failed>
            {activity.detail ||
              activity.summary ||
              "Could not evaluate the expression."}
          </MonoPre>
        ) : activity.detail ? (
          <MonoPre>{activity.detail}</MonoPre>
        ) : (
          <SummaryNote
            activity={activity}
            fallback="The result is no longer available."
          />
        )}
      </div>
    </>
  );
}

/**
 * A unified diff rendered as tinted rows: added lines green, removed lines
 * red, hunk headers quiet. A long unbroken line scrolls horizontally inside
 * the panel rather than stretching the chat bubble.
 */
export function DiffText({ diff }: { diff: string }) {
  return (
    <pre
      data-testid="edit-file-diff"
      className="max-w-full overflow-x-auto whitespace-pre font-mono text-xs leading-5"
    >
      {diff.split("\n").map((line, index) => {
        const tone = line.startsWith("+")
          ? "text-emerald-600 dark:text-emerald-400"
          : line.startsWith("-")
            ? "text-red-600 dark:text-red-400"
            : "text-muted-foreground";
        return (
          <div key={index} className={tone}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

/** The settled (completed/failed) body of an edit_file panel: the diff. */
export function EditFileDetail({ activity }: { activity: ToolActivity }) {
  if (activity.diff) return <DiffText diff={activity.diff} />;
  if (activity.state === "failed")
    return <FailedDetail activity={activity} fallback="The edit failed." />;
  return (
    <SummaryNote
      activity={activity}
      fallback="No changes - the file already had that content."
    />
  );
}

/**
 * edit_file calls get a dropdown showing the actual change: the unified diff
 * the server computed for the edit (before -> after), with additions and
 * removals tinted. It starts open while the edit runs so the live note is
 * visible, then collapses to the diff on demand. An edit whose content was
 * unchanged (or whose diff was not recorded) says so rather than opening an
 * empty panel.
 */
export function EditFileToolActivity({ activity }: { activity: ToolActivity }) {
  const running = activity.state === "running";
  return (
    <CollapsibleToolPanel
      testId="edit-file-tool-activity"
      panelTestId="edit-file-detail-panel"
      activity={activity}
      panelClassName={framedPanelClass("max-h-80")}
    >
      <div className={PANEL_SCROLL_CLASS}>
        {running ? (
          <LiveNote>{activity.detail || "The edit is being applied…"}</LiveNote>
        ) : (
          <EditFileDetail activity={activity} />
        )}
      </div>
    </CollapsibleToolPanel>
  );
}

/**
 * The settled body of a generate_image panel: the picture itself. A failed
 * call shows the real reason; a row whose image is missing (an older row, or
 * one whose payload exceeded the reader's guard) says so instead of opening
 * an empty frame.
 */
export function GeneratedImageDetail({ activity }: { activity: ToolActivity }) {
  if (activity.state === "failed")
    return (
      <FailedDetail
        activity={activity}
        fallback="The image could not be generated."
      />
    );
  if (activity.image)
    return (
      <img
        data-testid="generated-image"
        src={activity.image}
        alt="Image generated by Nova from your prompt"
        className="max-w-full rounded-lg border border-border/70 dark:border-white/10"
      />
    );
  return (
    <SummaryNote
      activity={activity}
      fallback="The generated image is no longer available."
    />
  );
}

/**
 * generate_image calls get a dropdown that holds the picture: while it runs it
 * opens with a live note, and once it settles the panel keeps the prompt and
 * the generated image visible - the image is the result, so it must not hide
 * behind a tap. It collapses only when the user closes it.
 */
export function GeneratedImageToolActivity({
  activity,
}: {
  activity: ToolActivity;
}) {
  const running = activity.state === "running";
  const args = parseToolArgs(activity);
  const prompt = trimmedArg(args, "prompt");
  const aspectRatio = trimmedArg(args, "aspect_ratio");
  return (
    <CollapsibleToolPanel
      testId="generate-image-tool-activity"
      panelTestId="generate-image-detail-panel"
      activity={activity}
      panelClassName={framedPanelClass("max-h-[34rem]")}
      startOpen={activity.image ? true : undefined}
    >
      {prompt ? (
        <div className={PANEL_HEADER_CLASS}>
          <PanelLabel>
            Prompt{aspectRatio ? ` · ${aspectRatio}` : ""}
          </PanelLabel>
          <p className="break-words whitespace-pre-wrap text-sm leading-6 text-foreground">
            {prompt}
          </p>
        </div>
      ) : null}
      <div className={PANEL_SCROLL_CLASS}>
        {running ? (
          <LiveNote>{activity.detail || "Generating the image…"}</LiveNote>
        ) : (
          <GeneratedImageDetail activity={activity} />
        )}
      </div>
    </CollapsibleToolPanel>
  );
}

/* ------------------------------------------------------------------ *
 * Run summaries: what a stretch of steps adds up to, in one line
 * ------------------------------------------------------------------ */

/**
 * Category labels for the run summary, as past-tense counts ("9 files read").
 * A run of 30 steps is a wall of one-liners; its shape - mostly reading,
 * some writing, a handful of commands - is what a reader actually wants.
 */
const LOCAL_OPEN_EXTENSIONS = new Set([
  "html",
  "htm",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "css",
  "json",
  "md",
  "txt",
  "csv",
  "xml",
  "yml",
  "yaml",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "pdf",
  "zip",
  "tar",
  "gz",
  "py",
  "rb",
  "go",
  "rs",
  "sh",
]);

function isDirectUrlBrowseCommand(command: string): boolean {
  const match = /^open\s+(.+)$/i.exec(command.trim());
  const target = match?.[1]
    ?.trim()
    .replace(/^['"]|['"]$/g, "")
    .split(/\s+/)[0];
  if (!target) return false;
  if (/^https?:\/\//i.test(target)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || /^[/~.]/.test(target))
    return false;
  const host = target.split(/[/?#]/)[0] ?? "";
  const extension = host.split(".").pop()?.toLowerCase() ?? "";
  return host.includes(".") && !LOCAL_OPEN_EXTENSIONS.has(extension);
}

const SUBAGENT_TOOL_NAMES = new Set([
  "run_vm_task",
  "editor",
  "code_task", // legacy rows from before the editor rename
  "research_web",
  "thinker",
]);

const CATEGORY_LABELS: Record<string, (count: string) => string> = {
  read_file: count => `${count} file${count === "1" ? "" : "s"} read`,
  write_file: count => `${count} file${count === "1" ? "" : "s"} written`,
  create_file: count => `${count} file${count === "1" ? "" : "s"} created`,
  edit_file: count => `${count} file${count === "1" ? "" : "s"} edited`,
  delete_file: count => `${count} file${count === "1" ? "" : "s"} deleted`,
  rename_file: count => `${count} file${count === "1" ? "" : "s"} renamed`,
  move_file: count => `${count} file${count === "1" ? "" : "s"} moved`,
  list_files: count => `${count} file listing${count === "1" ? "" : "s"}`,
  list_workspace: count => `${count} file listing${count === "1" ? "" : "s"}`,
  run_command: count => `${count} command${count === "1" ? "" : "s"} run`,
  run_bash: count => `${count} command${count === "1" ? "" : "s"} run`,
  create_folder: count => `${count} folder${count === "1" ? "" : "s"} created`,
  delete_folder: count => `${count} folder${count === "1" ? "" : "s"} deleted`,
  rename_folder: count => `${count} folder${count === "1" ? "" : "s"} renamed`,
  move_folder: count => `${count} folder${count === "1" ? "" : "s"} moved`,
  thinking: () => "thinking",
  delegated: count => `delegated ${count} time${count === "1" ? "" : "s"}`,
  "browsed-pages": count => `Browsed ${count} page${count === "1" ? "" : "s"}`,
  solve_equation: count =>
    `${count} equation${count === "1" ? "" : "s"} solved`,
  generate_image: count =>
    `${count} image${count === "1" ? "" : "s"} generated`,
  wake_sandbox: () => "workspace woken",
  read_memory: () => "memory read",
  search_memories: () => "memories searched",
  save_memory: () => "memory saved",
};

export type ActivitySummary = {
  total: number;
  completed: number;
  failed: number;
  running: number;
  /** The step happening now, when one is still running. */
  current?: ToolActivity;
  /** One-line headline: "Working now - Read File ..." / "Finished - 30 steps". */
  headline: string;
  /** "9 files read - 5 files written - 6 commands run" for long runs. */
  categories: string;
};

/**
 * Adds up a stretch of steps into what a reader needs at a glance: how
 * many there were, how many failed, what is happening right now, and -
 * for a long run - what the steps mostly were. The headline names the
 * current step while running, so "Working..." never has to be taken on
 * faith; a settled run reads as an outcome, not a tool count.
 */
export function summarizeActivities(
  activities: ToolActivity[]
): ActivitySummary {
  const total = activities.length;
  // One pass for the state counts, the current step and the category tally:
  // every run renders this, and a long run can hold dozens of steps.
  let failed = 0;
  let running = 0;
  let current: ToolActivity | undefined;
  const counts = new Map<string, number>();
  for (let index = 0; index < total; index += 1) {
    const activity = activities[index];
    if (activity.state === "failed") failed += 1;
    else if (activity.state === "running") {
      running += 1;
      // The newest running step wins, matching a reversed search.
      current = activity;
    }
    // All specialist/subagent calls share one category, regardless of type.
    if (SUBAGENT_TOOL_NAMES.has(activity.name)) {
      counts.set("delegated", (counts.get("delegated") ?? 0) + 1);
      continue;
    }
    // Only include actual streamed thinking blocks, once, without a count.
    if (activity.name === "thinking") {
      counts.set("thinking", 1);
      continue;
    }
    if (activity.name === "browse") {
      // Only direct URL navigation opens a page. Clicks, waits, screenshots,
      // and other desktop actions are useful in the detailed log, not here.
      const command = trimmedArg(parseToolArgs(activity), "command");
      if (activity.state !== "failed" && isDirectUrlBrowseCommand(command)) {
        counts.set("browsed-pages", (counts.get("browsed-pages") ?? 0) + 1);
      }
      continue;
    }
    counts.set(activity.name, (counts.get(activity.name) ?? 0) + 1);
  }
  const completed = total - failed - running;
  const categories = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, count]) => {
      const label = CATEGORY_LABELS[name];
      return label
        ? label(String(count))
        : `${count} ${toolLineText({ id: "", name, state: "completed", args: {} }).toLowerCase()}`;
    })
    .join(" · ");
  const headline = current
    ? `Working now — ${toolLineText(current)}`
    : failed > 0
      ? `${pluralize(total, "step")} · ${failed} failed`
      : `Finished · ${pluralize(total, "step")}`;
  return { total, completed, failed, running, current, headline, categories };
}

/** How many steps to show before "show all" - enough to see the shape of a
 * run, never a 30-row wall. */
const RECENT_STEPS = 5;

/**
 * The open body of a step list: what the steps mostly were, the failures
 * pinned first (they are the reason anyone opens the list), then the most
 * recent steps in order, with the rest behind a toggle. Chronological
 * order is kept inside each section so the list still reads as a story.
 */
function StepsDetail({ activities }: { activities: ToolActivity[] }) {
  const [showAll, setShowAll] = useState(false);
  const summary = summarizeActivities(activities);
  // Group first: an Editor delegation and the tool calls it made are one
  // unit, so a failed step inside it must not be pinned separately from
  // its panel, and a recent-steps slice must not cut a delegation in half.
  // Only a group whose own activity failed is pinned: an Editor that
  // recovered from a failed internal step (e.g. a test run) completed, so
  // its panel stays in chronological place with the failed step inside it.
  const groups = groupActivities(activities);
  const failedGroups = groups.filter(
    group => group.activity.state === "failed"
  );
  const failedIds = new Set(failedGroups.flatMap(group => group.activity.id));
  const hiddenCount = Math.max(0, groups.length - RECENT_STEPS);
  const recentGroups = showAll ? groups : groups.slice(-RECENT_STEPS);
  const recentShown =
    showAll || failedGroups.length === 0
      ? recentGroups
      : recentGroups.filter(group => !failedIds.has(group.activity.id));
  return (
    <div className="flex w-full min-w-0 flex-col gap-2.5">
      {activities.length >= 4 && summary.categories ? (
        <p
          data-testid="tool-run-categories"
          className="min-w-0 break-words text-[11px] font-medium leading-5 text-muted-foreground"
        >
          {summary.categories}
        </p>
      ) : null}
      {!showAll && failedGroups.length > 0 ? (
        <div className="flex w-full min-w-0 flex-col gap-2">
          <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-red-600 dark:text-red-400">
            Didn&#8217;t work
          </p>
          <GroupedRows groups={failedGroups} />
        </div>
      ) : null}
      {hiddenCount > 0 && !showAll ? (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="w-fit text-[11px] font-semibold text-muted-foreground transition hover:text-foreground"
        >
          + {pluralize(hiddenCount, "earlier step")} - show all{" "}
          {pluralize(activities.length, "step")}
        </button>
      ) : null}
      <div className="flex min-w-0 flex-col gap-2">
        <GroupedRows groups={recentShown} />
      </div>
      {showAll && hiddenCount > 0 ? (
        <button
          type="button"
          onClick={() => setShowAll(false)}
          className="w-fit text-[11px] font-semibold text-muted-foreground transition hover:text-foreground"
        >
          Show fewer
        </button>
      ) : null}
    </div>
  );
}

/**
 * "Worked for 1 min and 5 secs" / "Worked for 23 secs" / "Worked for 2 mins".
 * The finished-run label for the history toggle: whole minutes first, then
 * any remaining seconds, with the usual singular/plural wording.
 */
export function formatWorkedFor(totalSec: number): string {
  const sec = Math.max(0, Math.round(totalSec));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins === 0) return `Worked for ${rem} sec${rem === 1 ? "" : "s"}`;
  if (rem === 0) return `Worked for ${mins} min${mins === 1 ? "" : "s"}`;
  return `Worked for ${mins} min${mins === 1 ? "" : "s"} and ${rem} sec${rem === 1 ? "" : "s"}`;
}

/**
 * The static history bar above the one-at-a-time tool stage.
 *
 * It never animates or moves: its label simply updates as calls settle
 * ("2 files read · 1 command run · 1 failed") and, once the run finishes,
 * reads "Worked for N mins and N secs". Expanding it reveals that same
 * tally above the previous calls as Nova rows, each with its own
 * expandable detail. It starts collapsed, appears only after the first
 * call has arrived, and while open newly settled calls stack into the
 * list without animation (the current call keeps its place in the stage
 * below). A one-call run keeps the bar once finished - previous is empty
 * then, but the tally source still holds the call - so its "Worked for …"
 * label shows. Grouping first keeps an Editor delegation and the steps it
 * made together, exactly as the rest of the transcript renders them.
 */
export function ToolHistoryToggle({
  previous,
  tallyFrom,
  done = false,
  durationSec,
}: {
  /** Previous, settled calls only (the current call excluded). */
  previous: ToolActivity[];
  /**
   * What the tally counts. Defaults to `previous` (settled calls so far);
   * a finished run passes every call, so its expanded tally covers the
   * whole run even though the final call stays in the stage below.
   */
  tallyFrom?: ToolActivity[];
  /** True once the run has finished. */
  done?: boolean;
  /** Wall-clock seconds the run took, frozen when it finished. */
  durationSec?: number;
}) {
  const [open, setOpen] = useState(false);
  const phase = useCollapsiblePhase(open);
  const scrollRef = useRef<HTMLDivElement>(null);
  const summary = summarizeActivities(tallyFrom ?? previous);
  const failed = summary.failed;
  const tally = [summary.categories, failed > 0 ? `${failed} failed` : ""]
    .filter(Boolean)
    .join(" · ");
  const label =
    done && durationSec !== undefined ? formatWorkedFor(durationSec) : tally;

  // Keep the newest history row in view while expanded.
  useEffect(() => {
    if (!open || phase !== "open") return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, phase, previous.length]);

  // Visible once the run has any call to tally, not only once a call has
  // settled into `previous`: the first (still running) call already counts,
  // and a finished one-call run would otherwise hide its "Worked for …".
  if ((tallyFrom ?? previous).length === 0) return null;

  const groups = groupActivities(previous);

  return (
    <div data-testid="tool-history-toggle" className="flex flex-col">
      <button
        type="button"
        onClick={() => setOpen(previousOpen => !previousOpen)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-1 py-1.5 text-start transition hover:bg-foreground/[0.03] dark:hover:bg-white/[0.04]"
      >
        {failed > 0 ? (
          <TriangleAlert className="size-4 shrink-0 text-red-600 dark:text-red-400" />
        ) : (
          <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        )}
        <span
          data-testid="tool-history-toggle-label"
          className="min-w-0 whitespace-normal break-words text-[13px] font-medium leading-5 text-muted-foreground"
        >
          {label}
        </span>
        <ChevronDown
          className={`ms-auto size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {phase !== "closed" && (
        <div
          inert={!open}
          aria-hidden={!open}
          data-testid="tool-history-detail"
          className={`tool-panel-anim${phase === "closing" ? " tool-panel-anim-closing" : ""}`}
        >
          <div className="tool-panel-anim-body">
            {done && tally ? (
              <p
                data-testid="tool-history-tally"
                className="min-w-0 break-words px-1 pb-1 text-[11px] leading-4 text-muted-foreground"
              >
                {tally}
              </p>
            ) : null}
            <div
              ref={scrollRef}
              data-testid="tool-history-list"
              className="mt-1 max-h-52 overflow-y-auto border-s border-foreground/[0.08] ps-3 dark:border-white/[0.08]"
            >
              <div className="flex flex-col gap-1.5 py-1">
                <GroupedRows groups={groups} />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One tool call at a time, with a swipe-up handoff.
 *
 * The slot shows exactly the current display unit - Nova's own row or panel
 * for the newest call, with an Editor's own steps gathered inside it - so
 * the transcript reads as one live step instead of a growing log. When the
 * next call arrives, the previous unit swipes up and away while the new one
 * rises into its place; when the run finishes, the last call stays in the
 * slot and settles in place. A panel that needs room (a sub-agent's live
 * log, a generated image) grows the slot rather than clipping, and the
 * exiting copy is clipped by the slot's overflow so the handoff reads as a
 * single vertical pass.
 *
 * Implemented with CSS keyframes (the app carries no animation library):
 * the outgoing unit is kept mounted for the length of its exit while the
 * incoming one rises in underneath it. Under reduced motion the handoff
 * is instant.
 */
export function SingleToolStage({
  activities,
  working,
}: {
  activities: ToolActivity[];
  /** True while the agent run is in flight. */
  working: boolean;
}) {
  const groups = groupActivities(activities);
  const current = groups[groups.length - 1];
  const summary = summarizeActivities(activities);
  const failed = summary.failed;
  // Settled is read from the activities themselves, not only the working
  // flag: the status poll can lag a beat behind the ledger, and a run whose
  // calls have all settled should stop saying "Working now" (and stop
  // animating handoffs) as soon as that is true on screen.
  const finished = summary.running === 0;
  const [leaving, setLeaving] = useState<ActivityGroup | null>(null);
  const leavingTimerRef = useRef<number | undefined>(undefined);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  // When the current unit changes, keep the previous one mounted briefly
  // so it can swipe up out of the slot while the new unit rises in. Keyed
  // on the unit id alone (group objects are rebuilt every render): the
  // effect runs only on a real handoff, so streaming re-renders of the
  // running call never disturb the exit timer. The outgoing copy is read
  // from the current groups, so it shows the call as settled, tick and
  // all. A finished run never animates: its last call settles in place.
  const currentId = current?.activity.id;
  const previousCurrentIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previousId = previousCurrentIdRef.current;
    previousCurrentIdRef.current = currentId;
    if (!working && finished) {
      setLeaving(null);
      return;
    }
    if (previousId === undefined || previousId === currentId) return;
    const previousGroup = groupsRef.current[groupsRef.current.length - 2];
    if (!previousGroup) return;
    setLeaving(previousGroup);
    window.clearTimeout(leavingTimerRef.current);
    leavingTimerRef.current = window.setTimeout(() => setLeaving(null), 360);
  }, [currentId, working, finished]);
  useEffect(() => () => window.clearTimeout(leavingTimerRef.current), []);

  const stageLabel = !finished
    ? "Working now"
    : failed > 0
      ? "Finished with problems"
      : "Finished";

  return (
    <div
      data-testid="single-tool-stage"
      className="flex w-full min-w-0 flex-col gap-1.5"
    >
      <div className="flex min-w-0 items-center gap-2 px-1">
        {!finished ? (
          <WorkingAnimation size={24} />
        ) : failed > 0 ? (
          <TriangleAlert className="size-4 shrink-0 text-red-600 dark:text-red-400" />
        ) : (
          <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        )}
        <p
          data-testid="single-tool-stage-label"
          className={`min-w-0 truncate text-[13px] font-medium leading-5 ${
            !finished ? "text-foreground" : "text-muted-foreground"
          }`}
        >
          {stageLabel}
        </p>
        <p className="ms-auto shrink-0 text-[11px] font-medium text-muted-foreground">
          {pluralize(activities.length, "step")}
          {failed > 0 ? ` · ${failed} failed` : ""}
        </p>
      </div>
      <div className="relative w-full min-w-0 overflow-hidden">
        {leaving ? (
          <div
            key={`leaving-${leaving.activity.id}`}
            data-testid="single-tool-leaving"
            aria-hidden="true"
            className="tool-stage-leaving pointer-events-none absolute inset-x-0 top-0"
          >
            <ActivityRow
              activity={leaving.activity}
              editorSteps={
                isEditorActivity(leaving.activity)
                  ? leaving.editorSteps
                  : undefined
              }
            />
          </div>
        ) : null}
        <div
          key={current ? `current-${current.activity.id}` : "current-empty"}
          data-testid="single-tool-current"
          className={current ? "tool-stage-enter" : undefined}
        >
          {current ? (
            <ActivityRow
              activity={current.activity}
              editorSteps={
                isEditorActivity(current.activity)
                  ? current.editorSteps
                  : undefined
              }
            />
          ) : (
            <p className="px-1 py-1.5 text-[13px] font-medium leading-5 text-muted-foreground">
              Working now
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One collapsible group for a stretch of tool calls in the persisted
 * transcript. Instead of one full-width chip row per tool, consecutive tool
 * runs fold into a single quiet headline, open by default so the work is
 * readable without a tap; collapsing it restores the tidy-footnote reading a
 * finished conversation had. The headline is an outcome - what is
 * happening now, or how the run ended - not a tool count. A group that
 * still contains a running tool stays open too, so a refreshed browser keeps
 * showing live progress.
 */
function PersistedToolDetails({
  activities,
  ownerBadge,
  durationSec,
}: {
  activities: ToolActivity[];
  ownerBadge?: React.ReactNode;
  /** Wall-clock seconds the finished run took; shown as "Worked for …". */
  durationSec?: number;
}) {
  const [open, setOpen] = useState(true);
  const phase = useCollapsiblePhase(open);
  const summary = summarizeActivities(activities);
  const running = summary.running > 0;
  const StatusIcon =
    summary.failed > 0 && !running ? TriangleAlert : CheckCircle2;
  const iconClass = running
    ? "text-amber-600 dark:text-amber-400"
    : summary.failed > 0
      ? "text-red-600 dark:text-red-400"
      : "text-emerald-600 dark:text-emerald-400";
  const headline =
    !running && durationSec !== undefined
      ? formatWorkedFor(durationSec)
      : summary.headline;
  return (
    <div data-testid="tool-run-group" className="flex w-full min-w-0 flex-col">
      <button
        type="button"
        onClick={() => setOpen(previous => !previous)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-1 py-1.5 text-start transition hover:bg-foreground/[0.03] dark:hover:bg-white/[0.04]"
      >
        {running ? (
          <WorkingAnimation size={24} />
        ) : (
          <StatusIcon className={`size-4 shrink-0 ${iconClass}`} />
        )}
        {ownerBadge}
        <span
          data-testid="tool-run-group-summary"
          className={`min-w-0 whitespace-normal break-words text-[13px] font-medium leading-5 ${
            summary.running > 0 ? "text-foreground" : "text-muted-foreground"
          }`}
        >
          {headline}
        </span>
        <ChevronDown
          className={`ms-auto size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {phase !== "closed" && (
        <div
          inert={!open}
          aria-hidden={!open}
          data-testid="tool-run-group-detail"
          className={`tool-panel-anim${phase === "closing" ? " tool-panel-anim-closing" : ""}`}
        >
          <div className="tool-panel-anim-body">
            <div className="mt-1.5 flex w-full min-w-0 flex-col border-s border-foreground/[0.08] ps-3 dark:border-white/[0.08]">
              <StepsDetail activities={activities} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** The name of the desktop-browser tool whose live screen the chat can show. */
export const BROWSE_TOOL_NAME = "browse";

/** Whether this stretch of tool calls touched the desktop browser at all. */
export function hasBrowseActivity(activities: ToolActivity[]): boolean {
  return activities.some(activity => activity.name === BROWSE_TOOL_NAME);
}

/** Whether a browse call is running right now, so the stream should poll. */
export function isBrowsingNow(activities: ToolActivity[]): boolean {
  return activities.some(
    activity =>
      activity.name === BROWSE_TOOL_NAME && activity.state === "running"
  );
}

/**
 * The live view of a tool run: the history toggle above the single
 * one-at-a-time stage. Kept under its long-standing name because the
 * workspace renders every live run through it.
 */
function LiveActivityDetails({
  activities,
  working,
  durationSec,
  showLivestream = true,
}: {
  activities: ToolActivity[];
  working: boolean;
  showLivestream?: boolean;
  /** Wall-clock seconds the finished run took; labels the settled stage. */
  durationSec?: number;
}) {
  // History is every display unit before the current one: grouping first
  // keeps an Editor delegation (and the steps it made) in the stage while
  // it runs, instead of also listing those steps in the toggle above it.
  const groups = groupActivities(activities);
  const previous = groups
    .slice(0, -1)
    .flatMap(group => [group.activity, ...group.editorSteps])
    .filter(activity => activity.state !== "running");
  const done =
    !working && !activities.some(activity => activity.state === "running");
  // The tally counts settled calls plus the current one while working (the
  // running call is already a call the run has made), and every call once
  // finished. The expanded list still shows only `previous` above.
  const currentGroup = groups[groups.length - 1];
  const tallyFrom = done
    ? activities
    : [
        ...previous,
        ...(currentGroup
          ? [currentGroup.activity, ...currentGroup.editorSteps]
          : []),
      ];
  return (
    <div
      data-testid="live-activity-card"
      className="flex w-full min-w-0 flex-col gap-1.5"
    >
      <ToolHistoryToggle
        previous={previous}
        tallyFrom={tallyFrom}
        done={done}
        durationSec={durationSec}
      />
      <SingleToolStage activities={activities} working={working} />
      {showLivestream &&
        hasBrowseActivity(activities) &&
        (working || isBrowsingNow(activities)) && (
          <BrowserLivestream active={isBrowsingNow(activities)} />
        )}
    </div>
  );
}

/**
 * Keep the recording in the same parent and child slot across the handoff.
 * Only the surrounding tool views change type when the ledger takes over.
 */
export function ToolRunView({
  activities,
  live,
  activeTurn = false,
  durationSec,
  ownerBadge,
  showBrowser = true,
}: {
  activities: ToolActivity[];
  live: boolean;
  activeTurn?: boolean;
  durationSec?: number;
  ownerBadge?: React.ReactNode;
  /** Workspace owns the pinned browser while this turn is active. */
  showBrowser?: boolean;
}) {
  const browseIndex = activities.findIndex(
    activity =>
      showBrowser &&
      activity.name === BROWSE_TOOL_NAME &&
      activity.browserRecordingId
  );
  const browse = activities[browseIndex];
  const recordingId = browse?.browserRecordingId;
  return (
    <div className="flex w-full min-w-0 flex-col gap-1.5">
      {live && recordingId && browseIndex > 0 ? (
        <LiveActivityDetails
          activities={activities.slice(0, browseIndex)}
          working={activeTurn}
          showLivestream={false}
        />
      ) : null}
      {recordingId ? (
        <div className="flex w-full min-w-0 flex-col gap-1.5">
          {live ? <ActivityRow activity={browse} /> : null}
          <BrowserSessionPanel recordingId={recordingId} active={activeTurn} />
        </div>
      ) : null}
      {live ? (
        !recordingId || browseIndex < activities.length - 1 ? (
          <LiveActivityDetails
            activities={
              recordingId ? activities.slice(browseIndex + 1) : activities
            }
            working={activeTurn}
            showLivestream={showBrowser && !recordingId}
            durationSec={durationSec}
          />
        ) : null
      ) : (
        <PersistedToolDetails
          activities={activities}
          durationSec={durationSec}
          ownerBadge={ownerBadge}
        />
      )}
    </div>
  );
}

export function ToolRunGroup(props: {
  activities: ToolActivity[];
  ownerBadge?: React.ReactNode;
  durationSec?: number;
  activeTurn?: boolean;
}) {
  return <ToolRunView {...props} live={false} />;
}

export function LiveActivityCard({
  working,
  ...props
}: {
  activities: ToolActivity[];
  working: boolean;
  durationSec?: number;
}) {
  return (
    <ToolRunView
      {...props}
      live
      activeTurn={
        working ||
        props.activities.some(activity => activity.state === "running")
      }
    />
  );
}
