/** Nova's coding specialist delegate.
 *
 * The heavy lifting is done by the same model Nova's built-in gateway runs
 * on, served to the editor through Pollinations' unified API
 * (https://gen.pollinations.ai): the editor's default model id is
 * openai/gpt-6-luna, with tool calling and a 1M-token context (see
 * ENV.nimCoderApiUrl / nimCoderModel). The
 * calling agent describes the coding task and supplies any existing code or
 * errors as context; the specialist either returns complete, working code the agent
 * then places into the workspace with its file tools (single-shot), or -
 * when a live sandbox is available and the model supports function
 * calling - works autonomously: it lists, reads and writes workspace
 * files, runs commands, and iterates until the task is done. */

import { errorMessage } from "@shared/_core/errors";
import { ENV } from "./_core/env";
import { E2B_WORKSPACE_DIR, type E2BSandboxLike } from "./e2b";
import {
  CONTEXT_CHAR_BUDGET,
  SUBAGENT_MAX_TOKENS,
  compactContext,
  contextChars,
  executeSubagentToolCall,
  listWorkspaceFiles,
  subagentSandboxTools,
  subagentToolArgs,
  subagentToolSummary,
} from "./subagentRuntime";
import {
  NimContextLengthError,
  NimToolsUnsupportedError,
  runNimAgentChat,
  runNimChat,
  type NimAgentMessage,
  type NimAgentTool,
} from "./nim";

const CODER_SYSTEM_PROMPT = `You are Nova's coding specialist. You write, refactor, debug, and optimize real code for Nova's users.

Rules:
- Return complete, working code - full files or full functions, never "..." placeholders or instructions to imagine the rest.
- Match the language, framework, and style the task asks for; when the task includes existing code, extend or fix it in place without gratuitous rewrites.
- Prefer clarity over cleverness. Handle the obvious edge cases; comment only what is genuinely non-obvious.
- Never assume. Inspect the relevant files, repository state, installed skills, documentation, or other reliable source before making a choice, even when uncertainty is slight. If an important ambiguity remains after checking, ask one focused question or return the smallest safe change and clearly identify what is unresolved. Never invent APIs, paths, dependencies, data, or requirements.
- You may add a brief explanation before or after the code (a few sentences at most), but the code is the deliverable: no filler, no self-description, no apologies.
- If the task is impossible as stated (contradictory requirements, missing dependency that cannot be assumed), return the closest workable version and say in one line what you changed.`;

/**
 * The autonomous specialist's operating manual. It works directly in the
 * workspace sandbox: the durable store is synced into the sandbox before it
 * starts, and anything it writes there is synced back afterwards.
 */
const AUTONOMOUS_SYSTEM_PROMPT = `You are Nova's coding specialist, working autonomously inside the user's live workspace sandbox. The workspace files live in ${E2B_WORKSPACE_DIR} - they are the user's real files. You reason, read, write and run commands entirely on your own; nobody is watching mid-task.

Tools:
- list_files: every file in the workspace (paths relative to ${E2B_WORKSPACE_DIR}).
- read_file: one file's full content.
- write_file: create or completely overwrite one file. Always send the FULL final content, never placeholders or partial diffs.
- run_command: one bash command executed in ${E2B_WORKSPACE_DIR} - install dependencies, build, run, test. Output is truncated, so keep commands focused.

How to work:
1. List the files and read whatever the task touches before changing it. Explore in parallel when you can.
2. Write complete files. Keep the existing structure, framework and style unless the task says otherwise.
3. VERIFY your work: run the code, its tests, or at least a syntax/build check with run_command. If it fails, read the error, fix the file, and check again. Iterate - do not hand over unverified code.
4. Never delete or rename workspace files with shell commands (the durable store would resurrect them); to remove content, overwrite the file, and ask for deletions explicitly in your summary.
5. Stay inside the workspace: scratch files go in /tmp, installs go in the sandbox, and write_file only accepts workspace-relative paths.
6. When everything works, stop calling tools and reply with a short plain-text summary: what you built or fixed, the files you changed, how you verified it, and anything the user should do next.

Rules:
- Complete, working code only - never "..." placeholders or instructions to imagine the rest.
- Never assume. Inspect the relevant files, repository state, installed skills, documentation, or other reliable source before making a choice, even when uncertainty is slight. If an important ambiguity remains after checking, ask one focused question or return the smallest safe change and clearly identify what is unresolved. Never invent APIs, paths, dependencies, data, or requirements.
- If the task is impossible as stated, build the closest workable version and say in one line what you changed.`;

/** The tools the autonomous specialist may call in the sandbox. */
const CODER_TOOLS: NimAgentTool[] = subagentSandboxTools({
  writeFilePathExample: "index.html",
  runCommandDescription:
    "Run one bash command in the workspace directory - install, build, run, test. Output is truncated to the first 4000 characters.",
});

export type CoderResult = {
  /** The specialist's complete reply: the working code plus its brief explanation. */
  code: string;
  /** The NIM model ID that produced the reply. */
  model: string;
};

/**
 * One specialist tool call, streamed to the parent agent's activity feed in
 * the same shape as the parent's own tool activities. Args carry only the
 * short identifying fields (path, command) - never the file payloads.
 */
export type CoderToolActivity = {
  id: string;
  name: string;
  state: "running" | "completed" | "failed";
  args: Record<string, string>;
  summary?: string;
};

/**
 * Resumable state between time slices. A slice is one bounded run of the
 * autonomous loop (bounded by the caller's deadline, i.e. one serverless
 * invocation); when the slice ends before the task is finished, the loop
 * returns this checkpoint and the caller stores it durably. The next slice
 * resumes with the exact conversation, written files and counters - the
 * task no longer restarts from a bare prompt after a platform kill or a
 * segment deadline.
 */
export type CoderCheckpoint = {
  messages: NimAgentMessage[];
  writtenPaths: string[];
  commandsRun: number;
  roundsRun: number;
  /** How many slices this task has spanned (bounded by MAX_CODER_SLICES). */
  sliceCount: number;
};

/** Hard cap on slices per editor task, so a looping specialist dead-letters instead of resuming forever. */
export const MAX_CODER_SLICES = 20;
/** Minimum remaining slice time before a new model round may start. */
const CODER_ROUND_MIN_REMAINING_MS = 10_000;
/** Minimum remaining slice time before a tool call may start. */
const CODER_TOOL_MIN_REMAINING_MS = 5_000;

/**
 * Validates an untrusted persisted checkpoint (JSONB from a previous slice)
 * into a CoderCheckpoint, or undefined when it does not hold the shape the
 * loop needs. A malformed checkpoint degrades to a fresh start rather than
 * failing the task.
 */
export function parseCoderCheckpoint(value: unknown): CoderCheckpoint | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) return undefined;
  const messages: NimAgentMessage[] = [];
  for (const entry of raw.messages) {
    if (!entry || typeof entry !== "object") return undefined;
    const m = entry as Record<string, unknown>;
    if (m.role === "system" || m.role === "user") {
      if (typeof m.content !== "string") return undefined;
      messages.push({ role: m.role, content: m.content });
    } else if (m.role === "assistant") {
      if (m.content !== undefined && m.content !== null && typeof m.content !== "string")
        return undefined;
      const toolCalls = Array.isArray(m.tool_calls)
        ? (m.tool_calls as Array<Record<string, unknown>>)
            .filter(
              c =>
                c && typeof c === "object" &&
                typeof (c as { id?: unknown }).id === "string" &&
                typeof ((c as { function?: { name?: unknown } }).function?.name) === "string"
            )
            .map(c => ({
              id: String((c as { id: string }).id),
              type: "function" as const,
              function: {
                name: String((c as { function: { name: string } }).function.name),
                arguments:
                  typeof (c as { function?: { arguments?: unknown } }).function?.arguments === "string"
                    ? String((c as { function: { arguments: string } }).function.arguments)
                    : "{}",
              },
            }))
        : undefined;
      messages.push({
        role: "assistant",
        ...(typeof m.content === "string" ? { content: m.content } : {}),
        ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (m.role === "tool") {
      if (typeof m.tool_call_id !== "string" || typeof m.content !== "string")
        return undefined;
      messages.push({ role: "tool", tool_call_id: m.tool_call_id, content: m.content });
    } else {
      return undefined;
    }
  }
  const writtenPaths = Array.isArray(raw.writtenPaths)
    ? raw.writtenPaths.filter((p): p is string => typeof p === "string")
    : [];
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  return {
    messages,
    writtenPaths,
    commandsRun: num(raw.commandsRun),
    roundsRun: num(raw.roundsRun),
    sliceCount: num(raw.sliceCount),
  };
}

export type AutonomousCoderOptions = {
  /** The coding job, described completely. */
  task: string;
  /** Optional supporting material - existing code, exact errors, file layouts. */
  context?: string;
  /** Optional explicit target language or framework. */
  language?: string;
  /** The live workspace sandbox the specialist works in. */
  sandbox: E2BSandboxLike;
  /**
   * This slice's deadline (epoch ms). The loop checks it before every model
   * round and tool call and returns an incomplete, checkpointed outcome
   * instead of being killed mid-flight by the platform or the parent run.
   * Omit for an unbounded run (local/tests). The parent segment's own
   * deadline race remains as a backstop, but a checkpointed slice return
   * happens first - and even a raced slice is recoverable because the
   * checkpoint is persisted after every tool batch (see onCheckpoint).
   */
  deadlineAtMs?: number;
  /** Resume state from a previous slice of this same task. */
  checkpoint?: CoderCheckpoint;
  /**
   * Persisted after every completed tool batch while a deadline is set, so
   * even a platform kill mid-slice leaves the latest progress durable (the
   * caller stores it in the running-process ledger; best-effort).
   */
  onCheckpoint?: (checkpoint: CoderCheckpoint) => Promise<void> | void;
  /**
   * Write-through hook forwarded to the tool executor: called with
   * (path, content) after each write_file lands in the sandbox, so the
   * caller can persist the same bytes to the durable store immediately.
   */
  onFileWrite?: (path: string, content: string) => Promise<void> | void;
  /**
   * Called after a tool batch that executed run_command, BEFORE the batch's
   * checkpoint is persisted. Commands can create/modify files in the sandbox
   * without any write_file write-through, so the caller syncs the sandbox to
   * the durable store here; if this throws, the checkpoint does not advance
   * past the command batch (it must never claim effects a later restore
   * would not reproduce).
   */
  onCommandsSettled?: () => Promise<void> | void;
  /** Live progress notes for the user-facing activity panel. */
  onProgress?: (note: string) => void;
  /**
   * Streams every specialist tool call as a structured activity
   * (running → completed/failed), so the parent agent's chat shows the
   * editor's file reads, writes and commands the same way it shows its own
   * tool calls. The parent namespaces each id with its own call id.
   */
  onToolActivity?: (activity: CoderToolActivity) => void | Promise<void>;
};

export type CoderOutcome =
  | {
      kind: "autonomous";
      summary: string;
      writtenPaths: string[];
      commandsRun: number;
      rounds: number;
      model: string;
      /**
       * True when this slice ended at its deadline before the task finished:
       * `checkpoint` carries the resumable state and the caller must keep the
       * task's durable row open for the next slice instead of completing it.
       */
      incomplete?: boolean;
      checkpoint?: CoderCheckpoint;
    }
  | { kind: "single"; code: string; model: string };

/**
 * Runs the coding specialist as an autonomous agent in the live workspace
 * sandbox: it lists, reads and writes workspace files and runs commands on
 * its own, iterating until it replies with a final summary. Its writes are
 * mirrored onto the sandbox (the caller syncs them back into the durable
 * store). Falls back to the single-shot reply when the model does not
 * support function calling, so the caller only needs one outcome type.
 */
export async function runAutonomousCoderTask(
  options: AutonomousCoderOptions
): Promise<CoderOutcome> {
  const trimmedTask = options.task.trim();
  if (!trimmedTask) throw new Error("A coding task is required.");

  // Slice bookkeeping: a deadline bounds this invocation only. Before every
  // model round and tool call the loop checks the slice budget and, when it
  // is spent, returns a checkpointed incomplete outcome - the caller stores
  // the checkpoint durably and a fresh slice resumes the same conversation.
  // Without a deadline (local dev, tests) the loop is unbounded as before.
  const sliceDeadlineAtMs = options.deadlineAtMs;
  const remainingSliceMs = (): number =>
    sliceDeadlineAtMs === undefined
      ? Number.POSITIVE_INFINITY
      : sliceDeadlineAtMs - Date.now();
  const sliceEnded = (reserveMs: number) => remainingSliceMs() <= reserveMs;
  // True when a model request (including the single-shot fallback) was cut
  // short by THIS slice's deadline rather than failing on its own merits:
  // either the deadline has now passed, or the client aborted with its
  // timeout error. Such errors pause the slice; they are not task failures.
  const isSliceDeadlineAbort = (error: unknown): boolean =>
    sliceDeadlineAtMs !== undefined &&
    (sliceEnded(0) ||
      (error instanceof Error &&
        (error.name === "TimeoutError" ||
          error.message.includes("ran out of time"))));
  const buildCheckpoint = (): CoderCheckpoint => {
    // Compact a COPY before storing so the durable payload stays small. The
    // live conversation is left untouched: aggressive compaction truncates
    // recent tool results and stubs older ones, and the model must still
    // receive this batch's full results on its next request — only the
    // stored resume copy pays that price.
    const stored = JSON.parse(
      JSON.stringify(messages)
    ) as NimAgentMessage[];
    compactContext(stored, { aggressive: true });
    return {
      messages: stored,
      writtenPaths: Array.from(writtenPaths).sort(),
      commandsRun,
      roundsRun,
      sliceCount: (options.checkpoint?.sliceCount ?? 0) + 1,
    };
  };
  const persistCheckpoint = async () => {
    if (!options.onCheckpoint || sliceDeadlineAtMs === undefined) return;
    try {
      await options.onCheckpoint(buildCheckpoint());
    } catch {
      // Best-effort: the slice-end checkpoint is the guaranteed one.
    }
  };
  const incompleteOutcome = (reason: string): CoderOutcome => {
    const checkpoint = buildCheckpoint();
    return {
      kind: "autonomous",
      incomplete: true,
      checkpoint,
      summary:
        `The coding specialist paused (${reason}) after ${checkpoint.roundsRun} round(s): ` +
        `it wrote ${writtenPaths.size} file(s) and ran ${commandsRun} command(s). ` +
        `The task is not finished - it resumes automatically from where it stopped.`,
      writtenPaths: Array.from(writtenPaths).sort(),
      commandsRun,
      rounds: roundsRun,
      model: ENV.nimCoderModel,
    };
  };

  let messages: NimAgentMessage[];
  const writtenPaths = new Set<string>(options.checkpoint?.writtenPaths ?? []);
  let commandsRun = options.checkpoint?.commandsRun ?? 0;
  let roundsRun = options.checkpoint?.roundsRun ?? 0;
  if (options.checkpoint && options.checkpoint.messages.length > 0) {
    // Resume: replay the stored conversation exactly, then tell the model
    // it is continuing (its last exchange may be a tool batch awaiting a
    // reply, or the original task).
    messages = JSON.parse(
      JSON.stringify(options.checkpoint.messages)
    ) as NimAgentMessage[];
    messages.push({
      role: "user",
      content:
        `[Resuming after a time-slice pause] Continue the coding task from where you left off. ` +
        `Files you already wrote: ${writtenPaths.size > 0 ? Array.from(writtenPaths).sort().join(", ") : "(none yet)"}. ` +
        `Verify your work with run_command before finishing, as instructed.`,
    });
  } else {
    const workspaceListing = await listWorkspaceFiles(options.sandbox);
    const intro: string[] = [];
    if (options.language?.trim())
      intro.push(`Target language/framework: ${options.language.trim()}`);
    intro.push(`Coding task:\n\n${trimmedTask}`);
    if (options.context?.trim())
      intro.push(
        `Existing code, errors, and other context:\n\n${options.context.trim()}`
      );
    intro.push(
      `The workspace currently holds these files (paths relative to ${E2B_WORKSPACE_DIR}):\n\n${workspaceListing.result}`
    );
    messages = [
      { role: "system", content: AUTONOMOUS_SYSTEM_PROMPT },
      { role: "user", content: intro.join("\n\n") },
    ];
  }

  const initialRoundsRun = roundsRun;
  // A resumed task that has already spent its slice budget dead-letters
  // immediately instead of running one more slice only to be discarded by
  // the ledger's own cap check.
  if (
    options.checkpoint &&
    options.checkpoint.sliceCount >= MAX_CODER_SLICES
  ) {
    const checkpoint = buildCheckpoint();
    return {
      kind: "autonomous",
      incomplete: true,
      checkpoint,
      summary:
        `The coding specialist stopped: the task has already run too many time slices ` +
        `(${MAX_CODER_SLICES}) without finishing, so it will not resume again. ` +
        `It wrote ${writtenPaths.size} file(s) and ran ${commandsRun} command(s). ` +
        `Verify the changed files and present the result honestly.`,
      writtenPaths: Array.from(writtenPaths).sort(),
      commandsRun,
      rounds: roundsRun,
      model: ENV.nimCoderModel,
    };
  }
  while (true) {
    // Never start a model round the slice cannot plausibly finish: the
    // round would be aborted at the deadline (or the platform would kill
    // the invocation) and its reply lost. Pause with a checkpoint instead.
    if (sliceEnded(CODER_ROUND_MIN_REMAINING_MS)) {
      return incompleteOutcome("its time slice ended before the next step could start");
    }
    const round = roundsRun;
    roundsRun += 1;
    // Keep the request inside the model's window before it is refused: once
    // the history passes the budget, compact the older payloads now rather
    // than waiting for the context-length rejection.
    if (contextChars(messages) > CONTEXT_CHAR_BUDGET) {
      compactContext(messages);
    }
    let reply;
    try {
      const remaining = remainingSliceMs();
      reply = await runNimAgentChat({
        messages,
        tools: CODER_TOOLS,
        model: ENV.nimCoderModel,
        apiUrl: ENV.nimCoderApiUrl,
        apiKey: ENV.nimCoderApiKey,
        maxTokens: SUBAGENT_MAX_TOKENS,
        // With a slice deadline the request is clamped to the slice (the
        // deadlineAbort inside the NIM client enforces it); without one the
        // request is unbounded, as before.
        timeoutMs:
          sliceDeadlineAtMs === undefined
            ? Number.POSITIVE_INFINITY
            : Math.max(1, remaining),
        ...(sliceDeadlineAtMs !== undefined
          ? { deadlineAtMs: sliceDeadlineAtMs }
          : {}),
      });
    } catch (error) {
      // The slice deadline landed during the model request (the NIM client
      // aborted at the deadline): pause with the conversation intact rather
      // than reporting a failure. The failed round produced no reply, so
      // the checkpointed messages are exactly the pre-round state.
      if (isSliceDeadlineAbort(error)) {
        return incompleteOutcome("its time slice ended during a model request");
      }
      // The history outgrew the model's context window. Compact it hard and
      // retry the same round - the specialist keeps its place and the files
      // it already wrote - instead of ending the task on a limit that is
      // perfectly recoverable. Only when nothing more can be freed is the
      // honest, actionable summary below returned.
      if (error instanceof NimContextLengthError) {
        const freed = compactContext(messages, { aggressive: true });
        if (freed) {
          options.onProgress?.(
            "The task outgrew the model's context window - compacting earlier steps and continuing…"
          );
          continue;
        }
        // Only a compaction that freed nothing is the unrecoverable case.
        const summary = `The specialist's conversation grew past the model's context window and could no longer be compacted. It wrote ${writtenPaths.size} file(s) and ran ${commandsRun} command(s) before stopping. Verify the changed files it wrote, then delegate the remaining work as a fresh, smaller task so the specialist can start with a clean context.`;
        return {
          kind: "autonomous",
          summary,
          writtenPaths: Array.from(writtenPaths).sort(),
          commandsRun,
          rounds: roundsRun,
          model: ENV.nimCoderModel,
        };
      }
      // Some NIM-served models do not implement function calling: the
      // first request is rejected, and the task degrades to the classic
      // single-shot reply instead of failing the whole run.
      if (
        error instanceof NimToolsUnsupportedError &&
        round === initialRoundsRun
      ) {
        // The fallback inherits this slice's deadline: a pending single-shot
        // request must not outlive the slice (it would bypass every slice
        // check above). Deadline expiry degrades to a checkpointed pause —
        // the next slice retries the same fallback from the same state.
        let single: CoderResult;
        try {
          single = await runCoderTask(
            trimmedTask,
            options.context,
            options.language,
            sliceDeadlineAtMs !== undefined
              ? { deadlineAtMs: sliceDeadlineAtMs }
              : undefined
          );
        } catch (fallbackError) {
          if (isSliceDeadlineAbort(fallbackError)) {
            return incompleteOutcome(
              "its time slice ended during a model request"
            );
          }
          throw fallbackError;
        }
        return { kind: "single", ...single };
      }
      // Once the specialist has touched the workspace, a retry would
      // restart from a misleading clean slate (its writes are real, in the
      // sandbox). Report exactly what was done and let the caller verify.
      if (writtenPaths.size > 0 || commandsRun > 0) {
        const reason = errorMessage(error, "unknown error");
        return {
          kind: "autonomous",
          summary: `The specialist hit a failure mid-task after doing part of the work (${reason}). It wrote ${writtenPaths.size} file(s) and ran ${commandsRun} command(s). Verify the changed files, finish or fix the task, and present the result honestly.`,
          writtenPaths: Array.from(writtenPaths).sort(),
          commandsRun,
          // roundsRun counts every attempted request (the zero-based
          // round index would underreport by one).
          rounds: roundsRun,
          model: ENV.nimCoderModel,
        };
      }
      throw error;
    }
    // Kimi's thinking (max reasoning is requested for reasoning-capable
    // models) streams into the caller's progress notes so the user can watch
    // the specialist reason inside the editor tool's panel, like its file writes
    // and commands.
    if (reply.reasoning) {
      const flat = reply.reasoning.replace(/\s+/g, " ").trim();
      options.onProgress?.(
        `Thinking: ${flat.slice(0, 300)}${flat.length > 300 ? "…" : ""}`
      );
    }
    if (reply.kind === "text") {
      return {
        kind: "autonomous",
        summary: reply.text,
        writtenPaths: Array.from(writtenPaths).sort(),
        commandsRun,
        rounds: roundsRun,
        model: ENV.nimCoderModel,
      };
    }
    messages.push({
      role: "assistant",
      content: reply.text || undefined,
      tool_calls: reply.toolCalls.map(call => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments },
      })),
    });
    let sliceEndedDuringTools = false;
    let batchRanCommand = false;
    for (const call of reply.toolCalls) {
      // Stream the call as a first-class activity: running now, settled with
      // its real outcome below. Failed calls (non-zero exit, unsafe path,
      // rejected command) show up failed, exactly like the parent agent's
      // own tool rows. An emit failure must never break the specialist.
      const args = subagentToolArgs(call.name, call.arguments);
      // A call that cannot start inside the slice is stubbed, not executed:
      // every tool_call still gets its tool result (the conversation stays
      // valid), and the slice pauses right after this batch. The stubbed
      // calls run when the next slice resumes.
      if (!sliceEndedDuringTools && sliceEnded(CODER_TOOL_MIN_REMAINING_MS)) {
        sliceEndedDuringTools = true;
      }
      if (sliceEndedDuringTools) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content:
            "Not executed: the coding specialist's time slice ended before this call could start. It will run when the task resumes - do not assume its result.",
        });
        continue;
      }
      const emitActivity = async (
        state: CoderToolActivity["state"],
        summary?: string
      ) => {
        if (!options.onToolActivity) return;
        try {
          await options.onToolActivity({
            id: call.id,
            name: call.name,
            state,
            args,
            ...(summary !== undefined ? { summary } : {}),
          });
        } catch {}
      };
      await emitActivity("running");
      let execution: { ok: boolean; result: string };
      try {
        // The per-command default in executeSubagentToolCall (not a budget)
        // bounds one command, so a hung install or build cannot wedge the
        // specialist forever. With a slice deadline the command is also
        // clamped to the slice so it cannot outlive the invocation.
        const toolRemainingMs =
          sliceDeadlineAtMs === undefined
            ? undefined
            : Math.max(0, remainingSliceMs() - CODER_TOOL_MIN_REMAINING_MS);
        execution = await executeSubagentToolCall(
          options.sandbox,
          call.name,
          call.arguments,
          writtenPaths,
          toolRemainingMs,
          options.onFileWrite
        );
      } catch (error) {
        execution = {
          ok: false,
          result: `The tool call failed: ${errorMessage(error, "unknown error")}`,
        };
      }
      if (call.name === "run_command") {
        commandsRun += 1;
        batchRanCommand = true;
      }
      await emitActivity(
        execution.ok ? "completed" : "failed",
        subagentToolSummary(call.name, args, execution.ok)
      );
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: execution.result,
      });
    }
    // Command effects (files a command created or modified) live only in
    // the sandbox until synced. Settle them BEFORE the checkpoint records
    // this batch as done: if the sync fails, the checkpoint does not
    // advance past the command batch, so a later restore can never replay
    // a conversation claiming sandbox state the durable store lacks.
    let effectsSettled = true;
    if (batchRanCommand && options.onCommandsSettled) {
      try {
        await options.onCommandsSettled();
      } catch (error) {
        effectsSettled = false;
        console.error(
          "[Coder] could not persist command effects before checkpointing:",
          error instanceof Error ? error.message : error
        );
      }
    }
    // Durable progress after every tool batch: if the platform kills this
    // invocation mid-next-round, the stored checkpoint already holds every
    // completed tool result, so the resume continues instead of restarting.
    if (effectsSettled) await persistCheckpoint();
    if (sliceEndedDuringTools) {
      return incompleteOutcome(
        "its time slice ended before all requested steps could run"
      );
    }
  }

  // Unreachable: the loop above only exits by returning its outcome (a
  // final summary, a degraded single-shot reply, or an honest failure
  // report). TypeScript still wants a path out.
  throw new Error("unreachable");
}

/**
 * Delegates one coding task to the specialist and returns its complete
 * reply. @param task The coding job, described completely: goal, language,
 * constraints, what "done" means. @param context Optional supporting
 * material - existing code, the exact error output, file or API layouts. @param language Optional explicit target language or framework. Rejects when
 * the task is empty or the editor's model endpoint is not configured (the
 * operator must set POLLINATIONS_API_KEY, or the NVIDIA_NIM_CODER_API_KEY
 * override).
 */
export async function runCoderTask(
  task: string,
  context?: string,
  language?: string,
  options?: { deadlineAtMs?: number }
): Promise<CoderResult> {
  const trimmedTask = task.trim();
  if (!trimmedTask) throw new Error("A coding task is required.");

  const parts: string[] = [];
  if (language?.trim())
    parts.push(`Target language/framework: ${language.trim()}`);
  parts.push(`Coding task:\n\n${trimmedTask}`);
  if (context?.trim())
    parts.push(
      `Existing code, errors, and other context:\n\n${context.trim()}`
    );
  const code = await runNimChat({
    prompt: parts.join("\n\n"),
    systemPrompt: CODER_SYSTEM_PROMPT,
    model: ENV.nimCoderModel,
    apiUrl: ENV.nimCoderApiUrl,
    apiKey: ENV.nimCoderApiKey,
    maxTokens: SUBAGENT_MAX_TOKENS,
    // Unbounded unless the caller bounds this slice: with a deadline the
    // request is clamped to it (the NIM client aborts at the deadline), so
    // a fallback single-shot can never outlive its slice/segment.
    timeoutMs:
      options?.deadlineAtMs === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(1, options.deadlineAtMs - Date.now()),
    ...(options?.deadlineAtMs !== undefined
      ? { deadlineAtMs: options.deadlineAtMs }
      : {}),
  });
  return { code: code.trim(), model: ENV.nimCoderModel };
}
