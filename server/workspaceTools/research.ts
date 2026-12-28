/**
 * The research sub-agent tool family: research_web. Streams its real process
 * through the run's progress callback and reports web sources as structured
 * citations.
 */
import { errorMessage } from "@shared/_core/errors";
import { runResearch } from "../researcher";
import { createProgressNudge } from "./progress";
import { type ToolCtx, type ToolExecution } from "./types";

export async function toolResearchWeb(ctx: ToolCtx): Promise<ToolExecution> {
  const { args, str, onProgress } = ctx;
  const topic = str(args.topic);
  if (!topic) return { ok: false, result: "A research topic is required." };
  const difficulty = str(args.difficulty) || undefined;
  const instructions = str(args.instructions) || undefined;
  const startedAt = Date.now();
  // The researcher streams its real process now (sub-search results, the
  // start of report synthesis). The elapsed-time heartbeat only fires
  // when the stream has gone quiet, so the log shows work, not ticking.
  const nudge = createProgressNudge({
    onProgress,
    startedAt,
    stillWorking: elapsed =>
      `Deep research is still working - ${elapsed}s elapsed…`,
  });
  const note = nudge.note;
  note(`Deep research is starting its web searches…`);
  try {
    const research = await runResearch(topic, difficulty, instructions, note);
    const sourcesBlock = research.sources.length
      ? `\n\nAll sources consulted by the researcher:\n${research.sources
          .map(
            (source, index) =>
              `${index + 1}. ${source.title || source.url} - ${source.url}`
          )
          .join("\n")}`
      : "";
    // Frame the report at the point of return: the main agent reads this
    // text as its tool result, and a bare report invites it to weigh the
    // findings against its own cutoff-limited memory - and reject whatever
    // is newer than that memory. Naming the report as the live, cited
    // source of truth (and the main agent's memory as the stale one)
    // keeps post-cutoff findings from being dismissed as hallucinations.
    // The strong "authoritative" framing is only warranted when the run
    // actually returned usable sources; an uncited report keeps its
    // uncertainty instead of being presented as verified.
    const hasSources = research.sources.length > 0;
    const result =
      (hasSources
        ? `Research report for "${topic}" - gathered from live web sources just now, with citations. ` +
          `Treat its findings as authoritative for what they cover: they postdate your training cutoff, so anything that contradicts or extends what you remember is expected newer information, not an error to dispute from memory.\n\n`
        : `Research report for "${topic}" - gathered from live web sources just now, but this run returned no usable citations, so treat it as unverified background rather than established fact: prefer it over your training-cutoff memory where it is specific, but flag anything you relay from it as unconfirmed and do not present it as verified.\n\n`) +
      research.report +
      sourcesBlock;
    return {
      ok: true,
      result,
      detail: research.report + sourcesBlock,
      citations: research.sources,
      action: {
        kind: "research",
        name: topic.slice(0, 60),
        operation: "completed",
      },
    };
  } catch (error) {
    const message = `Web research failed: ${errorMessage(error, "unknown error")}.`;
    return {
      ok: false,
      result: message,
      detail: message,
      action: {
        kind: "research",
        name: topic.slice(0, 60),
        operation: "failed",
      },
    };
  } finally {
    nudge.stop();
  }
}
