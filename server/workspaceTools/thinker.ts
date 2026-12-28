/**
 * The thinker sub-agent tool family: one long model call that reasons through
 * a question. Its reasoning and analysis stream into the panel detail as they
 * arrive (accumulated, throttled - the same live-detail shape Nova's own
 * thinking block uses), with a quiet-stream heartbeat only for the gaps
 * before the first delta lands.
 */
import { errorMessage } from "@shared/_core/errors";
import { runThinkerTask } from "../thinker";
import { NimConfigError } from "../nim";
import { createProgressNudge } from "./progress";
import { type ToolCtx, type ToolExecution } from "./types";

/** How often accumulated streamed text is published to the panel. */
const STREAM_PUBLISH_INTERVAL_MS = 200;
/** Cap on the live text kept for the panel while the thinker runs. */
const STREAM_DETAIL_LIMIT = 16_000;

export async function toolThinker(ctx: ToolCtx): Promise<ToolExecution> {
  const { args, str, onProgress } = ctx;
  const question = str(args.question).trim();
  if (!question)
    return { ok: false, result: "A question to think through is required." };
  const context = str(args.context) || undefined;
  const startedAt = Date.now();
  // Live text: private reasoning first, then the analysis itself. Each part
  // accumulates separately so the panel can show what the thinker is doing
  // now without mixing the two streams together. Declared before the
  // heartbeat so the heartbeat can leave the stream alone once it starts.
  let reasoningText = "";
  let analysisText = "";
  let lastPublishedAt = 0;
  // The heartbeat fills only the silence before the first delta lands. Once
  // reasoning or analysis is streaming, an elapsed-time note would overwrite
  // the accumulated live text (running thinker details replace wholesale),
  // so it stands down and the next delta republishes the stream.
  const liveBody = () => analysisText || reasoningText;
  const nudge = createProgressNudge({
    onProgress: detail => {
      if (liveBody()) return;
      onProgress?.(detail);
    },
    startedAt,
    stillWorking: elapsed =>
      `The thinker sub-agent is still reasoning - ${elapsed}s elapsed…`,
  });
  const note = nudge.note;
  note("The thinker sub-agent is reasoning through the question…");
  const publishLive = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastPublishedAt < STREAM_PUBLISH_INTERVAL_MS) return;
    lastPublishedAt = now;
    const body = liveBody();
    if (!body) return;
    onProgress(body.slice(0, STREAM_DETAIL_LIMIT));
  };
  const onReasoning = (chunk: string) => {
    reasoningText += chunk;
    publishLive();
  };
  const onChunk = (chunk: string) => {
    analysisText += chunk;
    publishLive();
  };
  try {
    const thought = await runThinkerTask(question, context, {
      onReasoning,
      onChunk,
    });
    publishLive(true);
    return {
      ok: true,
      result: thought.analysis,
      detail: thought.analysis.slice(0, 16000),
      action: {
        kind: "tool",
        name: `thinker: ${question.slice(0, 45)}`,
        operation: "completed",
      },
    };
  } catch (error) {
    // Config problems (missing key, missing model ID for a custom
    // endpoint) already carry a clean, user-facing explanation.
    const message =
      error instanceof NimConfigError
        ? error.message
        : `The thinker sub-agent failed: ${errorMessage(error, "unknown error")}.`;
    return {
      ok: false,
      result: message,
      detail: message,
      action: {
        kind: "tool",
        name: `thinker: ${question.slice(0, 45)}`,
        operation: "failed",
      },
    };
  } finally {
    nudge.stop();
  }
}
