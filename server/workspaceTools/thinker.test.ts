import { beforeEach, describe, expect, it, vi } from "vitest";

const runThinkerTaskMock = vi.hoisted(() => vi.fn());
vi.mock("../thinker", () => ({
  runThinkerTask: runThinkerTaskMock,
}));
vi.mock("../nim", () => {
  class NimConfigError extends Error {}
  return { NimConfigError };
});

import { toolThinker } from "./thinker";
import type { ToolCtx } from "./types";

const str = (value: unknown) =>
  typeof value === "string" ? value : value == null ? "" : String(value);

function ctxWith(onProgress: (detail: string) => void): ToolCtx {
  return {
    args: { question: "Should we add a cache?", context: "500 rps" },
    str,
    onProgress,
  } as unknown as ToolCtx;
}

describe("toolThinker live streaming", () => {
  beforeEach(() => {
    runThinkerTaskMock.mockReset();
  });

  it("publishes the accumulated reasoning then analysis as it streams", async () => {
    const published: string[] = [];
    runThinkerTaskMock.mockImplementationOnce(
      async (
        _question: string,
        _context: string | undefined,
        stream: {
          onReasoning?: (chunk: string) => void;
          onChunk?: (chunk: string) => void;
        }
      ) => {
        stream.onReasoning?.("Weighing the options…");
        stream.onChunk?.("Yes - add a short TTL.");
        return { analysis: "Yes - add a short TTL.", model: "test-model" };
      }
    );

    const execution = await toolThinker(ctxWith(d => published.push(d)));

    expect(execution.ok).toBe(true);
    expect(execution.result).toBe("Yes - add a short TTL.");
    expect(execution.detail).toBe("Yes - add a short TTL.");
    // Starts with the quiet pre-stream note, then the accumulated text
    // replaces it wholesale (analysis once it exists, reasoning before).
    expect(published[0]).toContain("reasoning through the question");
    expect(published).toContain("Weighing the options…");
    expect(published[published.length - 1]).toBe("Yes - add a short TTL.");
  });

  it("never lets the heartbeat overwrite streamed text with an elapsed note", async () => {
    vi.useFakeTimers();
    try {
      const published: string[] = [];
      let release!: (value: { analysis: string; model: string }) => void;
      const pending = new Promise<{ analysis: string; model: string }>(
        resolve => {
          release = resolve;
        }
      );
      runThinkerTaskMock.mockImplementationOnce(
        async (
          _question: string,
          _context: string | undefined,
          stream: {
            onReasoning?: (chunk: string) => void;
            onChunk?: (chunk: string) => void;
          }
        ) => {
          stream.onReasoning?.("Still weighing it…");
          return pending;
        }
      );

      const running = toolThinker(ctxWith(d => published.push(d)));
      // Let the synchronous pre-stream note and first delta publish, then
      // advance past the heartbeat's quiet window while the call is still
      // in flight: the elapsed note must not replace the streamed text.
      await vi.waitFor(() => expect(published.length).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(published).not.toContainEqual(
        expect.stringContaining("elapsed")
      );
      expect(published).toContain("Still weighing it…");

      release({ analysis: "Done.", model: "test-model" });
      const execution = await running;
      expect(execution.ok).toBe(true);
      expect(published[published.length - 1]).toBe("Still weighing it…");
    } finally {
      vi.useRealTimers();
    }
  });
});
