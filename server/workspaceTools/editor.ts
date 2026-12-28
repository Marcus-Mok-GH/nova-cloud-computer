/**
 * The coding-specialist tool family: `editor` (runs the autonomous or
 * single-shot coding sub-agent) and `accept_own_coding` (the gate that lets a
 * user accept Nova's own coding while the specialist is down). Both live here
 * together because they share the specialist lifecycle.
 */
import { errorMessage } from "@shared/_core/errors";
import { sleep } from "@shared/timing";
import {
  runAutonomousCoderTask,
  runCoderTask,
  type CoderCheckpoint,
  type CoderOutcome,
  type CoderToolActivity,
} from "../coder";
import { NimConfigError } from "../nim";
import { syncAgentSandbox } from "../sandboxWorkspace";
import { persistWorkspaceTextFile } from "../workspace/workspaceSync";
import { trackRunningProcess } from "../runningProcesses";
import { recordSpecialistAcceptance } from "../workspace/workspaceAgentTypes";
import { createProgressNudge } from "./progress";
import { type ToolCtx, type ToolExecution } from "./types";

export async function toolAcceptOwnCoding(
  ctx: ToolCtx
): Promise<ToolExecution> {
  const { gate, ownerId } = ctx;
  if (!gate) {
    return {
      ok: false,
      result:
        "There is no pending coding-specialist acceptance question - continue normally.",
    };
  }
  if (gate.specialistDownThisRun) {
    return {
      ok: false,
      result:
        "The coding specialist failed in this same run, so the user has not had a turn to answer yet. " +
        "Tell the user the specialist is down, ask whether to proceed with Nova's own attempt, and end your turn. " +
        "Only call accept_own_coding in a later conversation turn, after the user explicitly accepted.",
      action: {
        kind: "tool",
        name: "accept_own_coding",
        operation: "failed",
      },
    };
  }
  if (!gate.awaitingAcceptance) {
    return {
      ok: false,
      result:
        "There is no pending coding-specialist acceptance question. Only call this tool when the user has just " +
        "explicitly accepted Nova writing the code itself while the specialist is down.",
      action: {
        kind: "tool",
        name: "accept_own_coding",
        operation: "failed",
      },
    };
  }
  gate.awaitingAcceptance = false;
  gate.blocked = false;
  await recordSpecialistAcceptance(ownerId, gate.chatId, "accepted");
  return {
    ok: true,
    result:
      "Recorded: the user accepted Nova writing this code itself without the coding specialist. " +
      "You may proceed with create_file/edit_file for this task, and say plainly that the result is Nova's own work.",
    action: {
      kind: "tool",
      name: "accept_own_coding",
      operation: "completed",
    },
  };
}

/**
 * Reserve at the end of the parent segment for checkpointing the editor
 * slice, syncing its files back, and persisting the segment's closing
 * reply. The editor slice stops itself this much before the segment
 * deadline (its own checks), so the parent's deadline race is a backstop
 * that should never fire - and even if sync overruns, the checkpoint is
 * already durable before the sync starts.
 *
 * Sized from production behavior: a full-workspace sync (up to 500 files,
 * sequential reads/writes) plus checkpointing regularly overran 30s, so
 * the platform's 300s kill landed mid-sync and the segment lost its
 * closing reply. 60s keeps the close inside the segment on realistic
 * workspaces while still leaving the slice usable time.
 */
const EDITOR_SLICE_CLOSE_RESERVE_MS = 60_000;

/**
 * Minimum segment time the NON-resumable single-shot shape (no live
 * sandbox) needs before it may start. That shape is one model request whose
 * result dies with this invocation — it cannot pause, checkpoint or resume
 * — so starting it late would lose the finished code when the segment ends
 * (and the continuation would proceed without it). Below this floor the
 * call defers to the next segment, which starts it fresh with a full
 * budget.
 *
 * Raised from 120s: a real coding request plus the caller's file placement
 * routinely exceeded 120s, so the segment deadline aborted it mid-flight
 * and the finished code was lost. Deferring to a fresh segment is cheaper
 * than losing completed work.
 */
const SINGLE_SHOT_MIN_REMAINING_MS = 180_000;

export async function toolEditor(ctx: ToolCtx): Promise<ToolExecution> {
  const {
    args,
    str,
    ownerId,
    computer,
    chatId,
    callId,
    sandbox,
    onProgress,
    onSubToolActivity,
    deadlineAtMs,
  } = ctx;
  const task = str(args.task).trim();
  if (!task) return { ok: false, result: "A coding task is required." };
  const context = str(args.context) || undefined;
  const language = str(args.language) || undefined;
  const startedAt = Date.now();
  // Durable ledger: the specialist task registers a running-process row BEFORE it starts, so when the platform
  // kills this invocation mid-task the reaper reconnects the editor to the same sandbox and finishes the coding
  // work in a fresh invocation - the sub-agent keeps running on its own instead of the main agent having to recall
  // it. Only the autonomous (sandbox) shape is resumable; the single-shot call is one bounded request whose result
  // dies with this invocation by design.
  const registerEditorProcess = (forChatId: string) =>
    trackRunningProcess({
      workspaceId: computer.workspace.id,
      chatId: forChatId,
      kind: "editor",
      payload: { task, context, language },
    }).catch(() => undefined);
  let process =
    sandbox && chatId ? await registerEditorProcess(chatId) : undefined;
  // One immediate retry: a transient ledger hiccup must not silently turn a
  // later slice pause into a false "resumable" promise — the pause branches
  // below require the durable row and fail honestly without it.
  if (sandbox && chatId && !process)
    process = await registerEditorProcess(chatId);
  let processStatus: "completed" | "failed" = "completed";
  // True when the specialist paused at its slice deadline with work
  // remaining: the durable row stays open (detached, not finished) so the
  // sweep resumes the next slice from the stored checkpoint.
  let keepProcessOpen = false;
  // This slice's deadline: the parent segment's deadline minus the close
  // reserve. Undefined when the run carries no deadline (tests/direct calls).
  const sliceDeadlineAtMs =
    deadlineAtMs !== undefined
      ? deadlineAtMs - EDITOR_SLICE_CLOSE_RESERVE_MS
      : undefined;
  // One coding task, two possible shapes: with a live sandbox the
  // specialist works autonomously (it lists, reads and writes workspace
  // files and runs commands itself, and its writes sync back into the
  // durable store); without one - or when the model lacks function
  // calling - it returns complete code for this agent to place. The
  // specialist streams its own steps; the elapsed-time heartbeat only
  // fires when its stream has gone quiet.
  const nudge = createProgressNudge({
    onProgress,
    startedAt,
    stillWorking: elapsed =>
      `The coding specialist is still working - ${elapsed}s elapsed…`,
  });
  const note = nudge.note;
  note(
    sandbox
      ? "The coding specialist is taking over the task - reading the workspace on its own…"
      : "The coding specialist is reading the task…"
  );
  const specialistError = (error: unknown) => {
    // Config problems already carry a clean, user-facing explanation.
    // Anything else is logged for diagnosis and replaced with a fixed
    // message: raw specialist errors can name internal services or
    // endpoints, and this text is fed back into the chat.
    if (error instanceof NimConfigError) return `${error.message}.`;
    console.error("[Editor] specialist failed:", error);
    return "The coding specialist failed unexpectedly. Please try again shortly.";
  };
  const runSpecialist = (): Promise<CoderOutcome> =>
    sandbox
      ? runAutonomousCoderTask({
          task,
          context,
          language,
          sandbox,
          ...(sliceDeadlineAtMs !== undefined
            ? { deadlineAtMs: sliceDeadlineAtMs }
            : {}),
          // Every completed tool batch checkpoints durably, so even a
          // platform kill mid-slice resumes from the last batch instead of
          // restarting the task.
          ...(process
            ? {
                onCheckpoint: (checkpoint: CoderCheckpoint) =>
                  process.checkpoint(
                    { editorCheckpoint: checkpoint },
                    { resetAttempts: true }
                  ),
              }
            : {}),
          // Write-through: each specialist write lands in the durable store
          // as it happens, so the main agent (which reads that store) sees
          // the editor's files immediately - not only after the batch sync.
          onFileWrite: async (path, content) => {
            await persistWorkspaceTextFile(ownerId, path, content);
          },
          // Files a command created/modified exist only in the sandbox;
          // sync them before the batch's checkpoint records the command as
          // done, so a kill + sandbox expiry cannot resurrect a
          // conversation that claims effects the restore does not have.
          onCommandsSettled: async () => {
            await syncAgentSandbox(ownerId, computer.workspace.id, sandbox);
          },
          onProgress: note,
          // The specialist's own tool calls stream out as real activity
          // rows, namespaced under this editor call's id so they can
          // never collide across editor invocations in one run. Args are
          // repacked into the same { arguments: json } shape every tool
          // row uses, so the client renders them with its usual labels.
          ...(onSubToolActivity
            ? {
                onToolActivity: (activity: CoderToolActivity) => {
                  return onSubToolActivity({
                    id: `${callId}:${activity.id}`,
                    name: activity.name,
                    state: activity.state,
                    args: { arguments: JSON.stringify(activity.args) },
                    // Without this stamp the client reads the step as
                    // Nova's own call and never gathers it into the
                    // Editor panel (its name alone cannot tell who made
                    // it - read_file/run_command are Nova's tools too).
                    owner: "coding-specialist",
                    ...(activity.summary ? { summary: activity.summary } : {}),
                  });
                },
              }
            : {}),
        })
      : runCoderTask(
          task,
          context,
          language,
          deadlineAtMs !== undefined ? { deadlineAtMs } : undefined
        ).then(result => ({
          kind: "single",
          ...result,
        }));
  // Shared deferral result for the single-shot shape (the pre-check below
  // and the deadline-abort conversion in the catch): the work has not
  // started, so nothing is lost — the next segment simply runs it fresh.
  const singleShotDeferral = (): ToolExecution => ({
    ok: true,
    editorIncomplete: true,
    result:
      `The coding specialist has not started: without a live sandbox it runs as one single request, and this segment has too little time left for that request to finish safely. ` +
      `The task "${task.slice(0, 200)}" was NOT started and runs at the start of the next segment automatically with a full time budget - do not claim the coding work is done and do not write the code yourself.`,
    detail:
      "Deferred to the next segment (single-shot specialist needs more time).",
    action: {
      kind: "tool",
      name: `editor: ${task.slice(0, 45)}`,
      operation: "completed",
    },
  });
  try {
    // Single-shot shape (no sandbox) cannot pause or resume: starting it
    // with too little segment time left would lose its result mid-request.
    // Defer instead. No durable row exists for this shape, so nothing waits
    // on it — the continuation schedules immediately and the next segment
    // starts the delegation fresh.
    if (
      !sandbox &&
      deadlineAtMs !== undefined &&
      deadlineAtMs - Date.now() < SINGLE_SHOT_MIN_REMAINING_MS
    ) {
      return singleShotDeferral();
    }
    // No slice time left in this segment: register-only pause. The durable
    // row above already holds the task; the sweep starts the first slice
    // in a fresh invocation with a full budget. (This replaces the old
    // behaviour of skipping the editor entirely when it was called late.)
    if (
      sandbox &&
      sliceDeadlineAtMs !== undefined &&
      sliceDeadlineAtMs <= Date.now()
    ) {
      // Without the durable row there is nowhere the task is recorded, so
      // a "queued, resumes automatically" promise would be false. Fail
      // honestly instead: this segment simply continues without the
      // specialist having started anything.
      if (!process) {
        return {
          ok: false,
          result:
            `The coding specialist could not be recorded for automatic resumption (its durable registration failed), so the task "${task.slice(0, 200)}" was NOT queued and has not started. ` +
            `Tell the user the coding work could not be set up in this segment, and ask whether to delegate it again shortly. Do not claim the work is done.`,
          detail: "Editor registration failed; task not queued.",
          action: {
            kind: "tool",
            name: `editor: ${task.slice(0, 45)}`,
            operation: "failed",
          },
        };
      }
      keepProcessOpen = true;
      return {
        ok: true,
        editorIncomplete: true,
        result:
          `The coding specialist has not started yet: this segment's time ran out before its slice could begin. ` +
          `The task "${task.slice(0, 200)}" is recorded and the specialist will start automatically in a fresh slice - ` +
          `do not claim the coding work is done and do not write the code yourself.`,
        detail: "Queued for the coding specialist's next slice.",
        action: {
          kind: "tool",
          name: `editor: ${task.slice(0, 45)}`,
          operation: "completed",
        },
      };
    }
    let outcome: CoderOutcome;
    try {
      outcome = await runSpecialist();
    } catch (error) {
      // A config error is deterministic - no retry helps, and the user
      // must hear exactly which key the operator has to set. Any
      // NimConfigError (missing key, missing model ID for a custom
      // endpoint, refused plaintext transport) is classified by type,
      // not by message text.
      if (error instanceof NimConfigError) throw error;
      const message = errorMessage(error, "");
      if (message.includes("not configured")) throw error;
      // Transient specialist failures (NIM hiccups) get one automatic
      // retry, so a single blip never pushes the agent into silently
      // hand-writing the code itself.
      const retryWaitMs = 1500;
      note("The coding specialist hit a snag - retrying once…");
      await sleep(retryWaitMs);
      outcome = await runSpecialist();
    }
    if (outcome.kind === "single") {
      return {
        ok: true,
        result: outcome.code,
        detail: outcome.code.slice(0, 16000),
        action: {
          kind: "tool",
          name: `editor: ${task.slice(0, 45)}`,
          operation: "completed",
        },
      };
    }
    if (outcome.kind === "autonomous" && outcome.incomplete) {
      // Slice paused with work remaining. Checkpoint FIRST (durable before
      // anything else can overrun), then sync the sandbox backstop, and
      // keep the process row open for the next slice. The parent segment
      // closes out-of-budget on this result (see editorIncomplete in the
      // run loop) and its continuation defers to this editor row.
      keepProcessOpen = true;
      if (outcome.checkpoint) {
        await process
          ?.checkpoint(
            { editorCheckpoint: outcome.checkpoint },
            { resetAttempts: true }
          )
          .catch(() => {});
      }
      await syncAgentSandbox(ownerId, computer.workspace.id, sandbox);
      const pausedFileList =
        outcome.writtenPaths.length > 0
          ? outcome.writtenPaths.join(", ")
          : "(none yet)";
      // Without the durable row the paused conversation was not recorded
      // anywhere, so there is nothing to resume from. The files written so
      // far are synced (above), but the task state is lost — report that
      // honestly instead of promising an automatic continuation that will
      // never happen. (The segment then continues normally; no editor row
      // exists for a continuation to defer to.)
      if (!process) {
        return {
          ok: false,
          result:
            `The coding specialist paused before finishing (${outcome.summary}) and the files it wrote so far were synced into the workspace. ` +
            `However, its task state could not be saved for automatic resumption, so the remaining work will NOT continue on its own. ` +
            `Tell the user plainly that the coding task stopped part-way (files written so far: ${pausedFileList}), and ask whether to delegate the remaining work again as a fresh task. Do not present the partial work as complete.`,
          detail: `${outcome.summary}\n\nFiles written so far: ${pausedFileList}`,
          action: {
            kind: "tool",
            name: `editor: ${task.slice(0, 45)}`,
            operation: "failed",
          },
        };
      }
      return {
        ok: true,
        editorIncomplete: true,
        result:
          `The coding specialist paused at its time slice before finishing. ${outcome.summary}\n\n` +
          `Files written so far: ${pausedFileList}. The task continues automatically in the next slice from the checkpointed conversation - ` +
          `do NOT present this as completed work and do not write the remaining code yourself.`,
        detail: `${outcome.summary}\n\nFiles written so far: ${pausedFileList}`,
        action: {
          kind: "tool",
          name: `editor: ${task.slice(0, 45)}`,
          operation: "completed",
        },
      };
    }
    // Autonomous: the specialist's writes are already in the sandbox -
    // sync them into the durable store now so this run's later rounds
    // (and the workspace UI) see the real files. syncAgentSandbox never
    // throws, but a sync that silently failed is not a success story:
    // the claim below is anchored on the files the specialist wrote
    // (authoritative from the loop), and the end-of-run sync is the
    // backstop - so the instruction to read the files back and verify
    // also catches a file the sync missed.
    await syncAgentSandbox(ownerId, computer.workspace.id, sandbox);
    const fileList =
      outcome.writtenPaths.length > 0
        ? outcome.writtenPaths.join(", ")
        : "(none)";
    return {
      ok: true,
      result:
        `The coding specialist worked autonomously in the sandbox. Its summary: ${outcome.summary}\n\n` +
        `Files it wrote: ${fileList}. Read the changed files back from the workspace, verify the work actually meets the task, fix anything it left broken, and present the result to the user. If a changed file is missing from the workspace, say so plainly instead of improvising it.`,
      detail: `${outcome.summary}\n\nFiles written: ${fileList}`.slice(
        0,
        16000
      ),
      action: {
        kind: "tool",
        name: `editor: ${task.slice(0, 45)}`,
        operation: "completed",
      },
    };
  } catch (error) {
    // The single-shot shape was cut off by this segment's deadline: the
    // work never started, so this is a deferral to the next segment, not a
    // specialist failure. (The request itself is deadline-bounded, so
    // nothing outlives the segment either.)
    if (
      !sandbox &&
      deadlineAtMs !== undefined &&
      Date.now() >= deadlineAtMs - 1_000
    ) {
      return singleShotDeferral();
    }
    // The task failed inside this invocation: the durable row closes with it - only a KILLED invocation leaves
    // its row behind for the reaper.
    processStatus = "failed";
    const message = specialistError(error);
    return {
      ok: false,
      result:
        `${message} The specialist is unavailable for this task, so do NOT silently write the code yourself: ` +
        `tell the user exactly that the coding specialist is down, and ask whether to proceed with Nova's own attempt. ` +
        `Non-trivial create_file and edit_file are blocked in this run; only in a LATER conversation turn, once the user has explicitly ` +
        `accepted Nova's own coding, call the accept_own_coding tool to record it, then write the code yourself and say plainly that ` +
        `it is Nova's own work without the specialist, so a broken result never comes as a surprise. ` +
        `Genuinely tiny fixes (a one-line change, a few lines of markup) remain allowed. ` +
        `If the user wants to wait instead, tell them the workspace owner needs to finish setting up the editor.`,
      detail: message,
      specialistDown: true,
      action: {
        kind: "tool",
        name: `editor: ${task.slice(0, 45)}`,
        operation: "failed",
      },
    };
  } finally {
    nudge.stop();
    if (keepProcessOpen) {
      // Paused slice: stop the beacon but leave the row running with its
      // checkpoint - the sweep resumes the next slice in a fresh invocation.
      process?.detach();
    } else {
      // Close the durable row for this task; a killed invocation never reaches this line, which is exactly how its
      // row becomes resumable.
      await process?.finish(processStatus);
    }
  }
}
