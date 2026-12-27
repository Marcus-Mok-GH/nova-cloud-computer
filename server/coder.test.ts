import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseCoderCheckpoint,
  runAutonomousCoderTask,
  runCoderTask,
} from "./coder";

const state = vi.hoisted(() => ({
  nimModel: "openai/gpt-6-luna",
  nimUrl: "https://gen.pollinations.ai/v1",
  nimKey: "sk-poll",
}));
vi.mock("./_core/env", () => ({
  ENV: {
    get nimCoderModel() {
      return state.nimModel;
    },
    get nimCoderApiUrl() {
      return state.nimUrl;
    },
    get nimCoderApiKey() {
      return state.nimKey;
    },
  },
}));

const runNimChatMock = vi.hoisted(() => vi.fn());
const runNimAgentChatMock = vi.hoisted(() => vi.fn());
vi.mock("./nim", () => {
  class NimToolsUnsupportedError extends Error {}
  class NimContextLengthError extends Error {}
  class NimConfigError extends Error {}
  return {
    runNimChat: runNimChatMock,
    runNimAgentChat: runNimAgentChatMock,
    NimToolsUnsupportedError,
    NimContextLengthError,
    NimConfigError,
  };
});

const { NimToolsUnsupportedError, NimContextLengthError } = await import(
  "./nim"
);

beforeEach(() => {
  runNimChatMock.mockReset();
  runNimAgentChatMock.mockReset();
  state.nimModel = "openai/gpt-6-luna";
  state.nimUrl = "https://gen.pollinations.ai/v1";
  state.nimKey = "sk-poll";
});

describe("runCoderTask", () => {
  it("assembles the language, task and context into one specialist prompt", async () => {
    runNimChatMock.mockResolvedValueOnce("```python\nprint('hi')\n```");

    const result = await runCoderTask(
      "write a hello world",
      "the file must be plain Python 3",
      "Python"
    );

    expect(result.code).toBe("```python\nprint('hi')\n```");
    expect(result.model).toBe("openai/gpt-6-luna");
    const [options] = runNimChatMock.mock.calls[0];
    expect(options.systemPrompt).toContain("Nova's coding specialist");
    expect(options.prompt).toBe(
      [
        "Target language/framework: Python",
        "Coding task:\n\nwrite a hello world",
        "Existing code, errors, and other context:\n\nthe file must be plain Python 3",
      ].join("\n\n")
    );
  });

  it("runs on the editor's own endpoint and key, not the shared NIM configuration", async () => {
    runNimChatMock.mockResolvedValueOnce("code");
    await runCoderTask("fix it");
    const [options] = runNimChatMock.mock.calls[0];
    expect(options.model).toBe("openai/gpt-6-luna");
    expect(options.apiUrl).toBe("https://gen.pollinations.ai/v1");
    expect(options.apiKey).toBe("sk-poll");
  });

  it("gives the model request no timeout and no deadline", async () => {
    runNimChatMock.mockResolvedValueOnce("code");
    await runCoderTask("fix it");
    const options = runNimChatMock.mock.calls[0][0];
    expect(options.timeoutMs).toBe(Number.POSITIVE_INFINITY);
    expect(options).not.toHaveProperty("deadlineAtMs");
  });

  it("omits the optional language and context lines when not provided", async () => {
    runNimChatMock.mockResolvedValueOnce("code");
    await runCoderTask("fix the bug");
    expect(runNimChatMock.mock.calls[0][0].prompt).toBe(
      "Coding task:\n\nfix the bug"
    );
  });

  it("rejects an empty task before calling the model", async () => {
    await expect(runCoderTask("   ")).rejects.toThrow(
      "A coding task is required."
    );
    expect(runNimChatMock).not.toHaveBeenCalled();
  });

  it("propagates configuration errors verbatim", async () => {
    runNimChatMock.mockRejectedValueOnce(
      new Error(
        "The coding specialist is not configured on this workspace - the workspace owner must finish setting it up."
      )
    );
    await expect(runCoderTask("write tests")).rejects.toThrow(
      "The coding specialist is not configured on this workspace - the workspace owner must finish setting it up."
    );
  });
});

// A fake sandbox the autonomous specialist can work in.
const fakeSandbox = () => {
  const writes: Array<{ path: string; content: string }> = [];
  return {
    writes,
    sandboxId: "sbx-coder",
    files: {
      write: vi.fn(async (path: string, data: unknown) =>
        writes.push({ path, content: String(data) })
      ),
      read: vi.fn(async () => "<html>old</html>"),
      list: vi.fn(async () => []),
    },
    commands: {
      run: vi.fn(async (command: string) => ({
        exitCode: 0,
        stdout: command.includes("find")
          ? "./index.html\nwelcome.md\n"
          : "all good",
        stderr: "",
      })),
    },
  };
};

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  kind: "tool_calls" as const,
  text: "",
  toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
});
const textReply = (text: string) => ({ kind: "text" as const, text });

describe("runAutonomousCoderTask", () => {
  let calls = 0;
  beforeEach(() => {
    calls = 0;
  });
  it("explores, writes and verifies on its own, then reports a summary", async () => {
    const sandbox = fakeSandbox();
    const progress: string[] = [];
    const activities: Array<{
      id: string;
      name: string;
      state: string;
      args: Record<string, string>;
      summary?: string;
    }> = [];
    runNimAgentChatMock
      .mockResolvedValueOnce(toolCall("c1", "list_files", {}))
      .mockResolvedValueOnce(
        toolCall("c2", "write_file", {
          path: "index.html",
          content: "<html>game</html>",
        })
      )
      .mockResolvedValueOnce(
        toolCall("c3", "run_command", {
          command: "python3 -m http.server --check",
        })
      )
      .mockResolvedValueOnce(textReply("Built the game and verified it runs."));

    const outcome = await runAutonomousCoderTask({
      task: "build a game",
      language: "HTML",
      sandbox: sandbox as never,
      onProgress: note => progress.push(note),
      onToolActivity: activity => {
        activities.push(activity);
      },
    });

    expect(outcome).toEqual({
      kind: "autonomous",
      summary: "Built the game and verified it runs.",
      writtenPaths: ["index.html"],
      commandsRun: 1,
      rounds: 4,
      model: "openai/gpt-6-luna",
    });
    // The write landed in the sandbox at the workspace path.
    expect(sandbox.writes).toEqual([
      { path: "/home/user/workspace/index.html", content: "<html>game</html>" },
    ]);
    // The command ran inside the workspace directory.
    const command = sandbox.commands.run.mock.calls.find(args =>
      String(args[0]).includes("http.server")
    );
    expect(String(command?.[0])).toContain("cd /home/user/workspace &&");
    // The loop fed each tool result back under its tool call id, with the
    // full conversation preserved round over round.
    const lastCallMessages = runNimAgentChatMock.mock.calls[3][0].messages;
    const toolResults = lastCallMessages.filter(m => m.role === "tool");
    expect(toolResults.map(m => m.tool_call_id)).toEqual(["c1", "c2", "c3"]);
    expect(toolResults[0].content).toContain("index.html");
    expect(toolResults[1].content).toContain("Wrote index.html");
    expect(toolResults[2].content).toContain("[exit code 0]");
    // The very first prompt carried the task and the workspace listing.
    const firstCallMessages = runNimAgentChatMock.mock.calls[0][0].messages;
    expect(firstCallMessages[1].content).toContain(
      "Coding task:\n\nbuild a game"
    );
    // Every specialist tool call streamed as a running→completed activity
    // with its identifying args, in call order.
    expect(activities.map(a => `${a.id}:${a.name}:${a.state}`)).toEqual([
      "c1:list_files:running",
      "c1:list_files:completed",
      "c2:write_file:running",
      "c2:write_file:completed",
      "c3:run_command:running",
      "c3:run_command:completed",
    ]);
    expect(activities[2].args).toEqual({ path: "index.html" });
    expect(activities[3].summary).toBe("Wrote index.html.");
    expect(activities[4].args).toEqual({
      command: "python3 -m http.server --check",
    });
  });

  it("marks a failing command's activity as failed without breaking the loop", async () => {
    const sandbox = fakeSandbox();
    const activities: Array<{
      id: string;
      name: string;
      state: string;
      summary?: string;
    }> = [];
    sandbox.commands.run.mockImplementation(async (command: string) =>
      String(command).includes("find")
        ? { exitCode: 0, stdout: "./app.py\n", stderr: "" }
        : { exitCode: 2, stdout: "", stderr: "module not found" }
    );
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("c1", "run_command", { command: "python3 app.py" })
      )
      .mockResolvedValueOnce(
        textReply("The command failed; here is the state.")
      );

    const outcome = await runAutonomousCoderTask({
      task: "run it",
      sandbox: sandbox as never,
      onToolActivity: activity => {
        activities.push(activity);
      },
    });

    expect(outcome.kind).toBe("autonomous");
    const settled = activities.filter(a => a.state !== "running");
    expect(settled).toHaveLength(1);
    expect(settled[0].state).toBe("failed");
    expect(settled[0].summary).toContain("Command failed");
    // The loop continued past the failure and summarized normally.
    expect(runNimAgentChatMock).toHaveBeenCalledTimes(2);
  });

  it("reports a failed workspace listing as failed instead of an empty workspace", async () => {
    const sandbox = fakeSandbox();
    const activities: Array<{
      id: string;
      name: string;
      state: string;
      summary?: string;
    }> = [];
    // The intro-prompt listing runs before the loop; make it fail, then have
    // the specialist's explicit list_files call fail the same way.
    sandbox.commands.run.mockRejectedValue(new Error("sandbox gone"));
    runNimAgentChatMock
      .mockResolvedValueOnce(toolCall("c1", "list_files", {}))
      .mockResolvedValueOnce(textReply("Could not list the workspace."));

    const outcome = await runAutonomousCoderTask({
      task: "see what is here",
      sandbox: sandbox as never,
      onToolActivity: activity => {
        activities.push(activity);
      },
    });

    // The intro prompt carried the failure text, not a clean empty listing.
    const firstPrompt = runNimAgentChatMock.mock.calls[0][0].messages[1]
      .content as string;
    expect(firstPrompt).toContain("could not list the workspace");
    const settled = activities.filter(a => a.state !== "running");
    expect(settled).toHaveLength(1);
    expect(settled[0].state).toBe("failed");
    expect(settled[0].summary).toContain("Could not list the workspace files");
    expect(outcome.kind).toBe("autonomous");
  });

  it("runs the autonomous loop on the editor's own endpoint and key", async () => {
    runNimAgentChatMock.mockResolvedValueOnce(textReply("Done."));
    await runAutonomousCoderTask({
      task: "do it",
      sandbox: fakeSandbox() as never,
    });
    const [options] = runNimAgentChatMock.mock.calls[0];
    expect(options.model).toBe("openai/gpt-6-luna");
    expect(options.apiUrl).toBe("https://gen.pollinations.ai/v1");
    expect(options.apiKey).toBe("sk-poll");
  });

  it("falls back to the single-shot reply when the model rejects tools", async () => {
    runNimAgentChatMock.mockRejectedValueOnce(
      new NimToolsUnsupportedError(
        "NVIDIA NIM responded with status 400: tools unsupported."
      )
    );
    runNimChatMock.mockResolvedValueOnce("def solve(): pass");

    const outcome = await runAutonomousCoderTask({
      task: "write a solver",
      sandbox: fakeSandbox() as never,
    });

    expect(outcome).toEqual({
      kind: "single",
      code: "def solve(): pass",
      model: "openai/gpt-6-luna",
    });
  });

  it("has no step cap: keeps working past the old 12-round limit until the model summarizes", async () => {
    let calls = 0;
    runNimAgentChatMock.mockImplementation(async () => {
      calls += 1;
      if (calls < 15) return toolCall(`c${calls}`, "list_files", {});
      return textReply("All done.");
    });

    const outcome = await runAutonomousCoderTask({
      task: "a long task",
      sandbox: fakeSandbox() as never,
    });

    expect(calls).toBe(15);
    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.summary).toBe("All done.");
    expect(outcome.rounds).toBe(15);
  });

  it("is not on a clock: unbounded model requests with no deadline", async () => {
    runNimAgentChatMock.mockImplementation(async () => {
      calls += 1;
      if (calls > 2) return textReply("Done.");
      return toolCall(`c${calls}`, "list_files", {});
    });

    await runAutonomousCoderTask({
      task: "a task with many steps",
      sandbox: fakeSandbox() as never,
    });

    expect(calls).toBe(3);
    for (const call of runNimAgentChatMock.mock.calls) {
      expect(call[0].timeoutMs).toBe(Number.POSITIVE_INFINITY);
      expect(call[0]).not.toHaveProperty("deadlineAtMs");
    }
  });

  it("rejects unsafe write paths without touching the sandbox", async () => {
    const sandbox = fakeSandbox();
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("c1", "write_file", {
          path: "../outside.txt",
          content: "nope",
        })
      )
      .mockResolvedValueOnce(textReply("Nothing to do."));

    await runAutonomousCoderTask({
      task: "do something",
      sandbox: sandbox as never,
    });

    expect(sandbox.writes).toEqual([]);
    const toolResult = runNimAgentChatMock.mock.calls[1][0].messages.find(
      m => m.role === "tool"
    );
    expect(toolResult.content).toContain("Unsafe path: ../outside.txt");
  });

  it("refuses an empty task before calling the model", async () => {
    await expect(
      runAutonomousCoderTask({ task: "  ", sandbox: fakeSandbox() as never })
    ).rejects.toThrow("A coding task is required.");
    expect(runNimAgentChatMock).not.toHaveBeenCalled();
  });

  it("writes file content byte-exact, preserving indentation and trailing newlines", async () => {
    const sandbox = fakeSandbox();
    const content = "  indented()\n\n# trailing newline\n";
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("c1", "write_file", { path: "app.py", content })
      )
      .mockResolvedValueOnce(textReply("Done."));

    await runAutonomousCoderTask({
      task: "write it",
      sandbox: sandbox as never,
    });

    expect(sandbox.writes).toEqual([
      { path: "/home/user/workspace/app.py", content },
    ]);
  });

  it("rejects shell deletes and renames at the boundary", async () => {
    const sandbox = fakeSandbox();
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("c1", "run_command", { command: "rm -rf src" })
      )
      .mockResolvedValueOnce(
        toolCall("c2", "run_command", { command: "git mv a.py b.py" })
      )
      .mockResolvedValueOnce(textReply("Done."));

    await runAutonomousCoderTask({
      task: "clean up",
      sandbox: sandbox as never,
    });

    const toolResults = runNimAgentChatMock.mock.calls[2][0].messages.filter(
      m => m.role === "tool"
    );
    expect(toolResults[0].content).toContain(
      "Rejected: this workspace must not delete"
    );
    expect(toolResults[1].content).toContain(
      "Rejected: this workspace must not delete"
    );
    // The destructive commands never reached the sandbox.
    expect(
      sandbox.commands.run.mock.calls.some(args =>
        String(args[0]).includes("rm -rf")
      )
    ).toBe(false);
    expect(
      sandbox.commands.run.mock.calls.some(args =>
        String(args[0]).includes("git mv")
      )
    ).toBe(false);
  });

  it("reports partial work instead of throwing when a mid-task model call fails", async () => {
    const sandbox = fakeSandbox();
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("c1", "write_file", {
          path: "half.py",
          content: "print('half')",
        })
      )
      .mockRejectedValueOnce(
        new Error("NVIDIA NIM responded with status 502.")
      );

    const outcome = await runAutonomousCoderTask({
      task: "build it",
      sandbox: sandbox as never,
    });

    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.summary).toContain("failure mid-task");
    expect(outcome.summary).toContain("status 502");
    expect(outcome.writtenPaths).toEqual(["half.py"]);
  });

  it("compacts the conversation and continues when the model rejects an over-long context", async () => {
    const sandbox = fakeSandbox();
    const progress: string[] = [];
    // A long assistant turn is what compaction can free; the context-length
    // rejection must not abort the task NOR fall back to a single-shot reply.
    runNimAgentChatMock
      .mockResolvedValueOnce({
        kind: "tool_calls" as const,
        text: "x".repeat(3_000),
        toolCalls: [{ id: "c1", name: "list_files", arguments: "{}" }],
      })
      .mockRejectedValueOnce(
        new NimContextLengthError(
          "The coding service responded with status 400: maximum context length exceeded."
        )
      )
      .mockResolvedValueOnce(textReply("Done."));

    const outcome = await runAutonomousCoderTask({
      task: "a long task",
      sandbox: sandbox as never,
      onProgress: note => progress.push(note),
    });

    expect(outcome.kind).toBe("autonomous");
    expect(outcome.summary).toBe("Done.");
    expect(runNimAgentChatMock).toHaveBeenCalledTimes(3);
    // The retry after compaction no longer carries the long assistant text.
    const retryMessages = runNimAgentChatMock.mock.calls[2][0].messages;
    const longAssistant = retryMessages.find(
      (m: { role: string }) => m.role === "assistant"
    );
    expect(String(longAssistant.content).length).toBeLessThan(3_000);
    expect(progress.join(" ")).toContain("context window");
  });

  it("stops honestly when the context overflows and cannot be compacted further", async () => {
    const sandbox = fakeSandbox();
    // Only short exchange so far: aggressive compaction frees nothing, so the
    // specialist reports exactly what it did instead of retrying forever.
    runNimAgentChatMock
      .mockResolvedValueOnce(toolCall("c1", "list_files", {}))
      .mockRejectedValueOnce(
        new NimContextLengthError(
          "The coding service responded with status 400: maximum context length exceeded."
        )
      );

    const outcome = await runAutonomousCoderTask({
      task: "a long task",
      sandbox: sandbox as never,
    });

    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.summary).toContain("context window");
    expect(outcome.summary).toContain("fresh, smaller task");
    expect(outcome.writtenPaths).toEqual([]);
    expect(runNimAgentChatMock).toHaveBeenCalledTimes(2);
  });

  it("compacts and retries when the conversation outgrows the context window, with no deadline in the way", async () => {
    const sandbox = fakeSandbox();
    // The first round's long assistant text is compactable, so hard compaction
    // frees space and the same round retries instead of stopping.
    runNimAgentChatMock
      .mockResolvedValueOnce({
        kind: "tool_calls" as const,
        text: "x".repeat(3_000),
        toolCalls: [{ id: "c1", name: "list_files", arguments: "{}" }],
      })
      .mockRejectedValueOnce(
        new NimContextLengthError(
          "The coding service responded with status 400: maximum context length exceeded."
        )
      )
      .mockResolvedValueOnce(textReply("Done."));

    const outcome = await runAutonomousCoderTask({
      task: "a long task",
      sandbox: sandbox as never,
    });

    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.summary).toBe("Done.");
    expect(runNimAgentChatMock).toHaveBeenCalledTimes(3);
  });

  it("runs the tool calls its model round returns, whatever the wall clock says", async () => {
    const sandbox = fakeSandbox();
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("c1", "run_command", { command: "touch ran-anyway" })
      )
      .mockResolvedValueOnce(textReply("Done."));

    const outcome = await runAutonomousCoderTask({
      task: "run one command",
      sandbox: sandbox as never,
    });

    const ran = sandbox.commands.run.mock.calls.map(call => String(call[0]));
    expect(ran.some(command => command.includes("ran-anyway"))).toBe(true);
    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.commandsRun).toBe(1);
  });

  it("drops the file payloads of old tool calls so repeated large writes cannot pin the context open", async () => {
    const sandbox = fakeSandbox();
    const big = "A".repeat(3_000);
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("w1", "write_file", { path: "big.txt", content: big })
      )
      .mockResolvedValueOnce(toolCall("l2", "list_files", {}))
      .mockResolvedValueOnce(toolCall("l3", "list_files", {}))
      .mockResolvedValueOnce(toolCall("l4", "list_files", {}))
      .mockRejectedValueOnce(
        new NimContextLengthError(
          "The coding service responded with status 400: maximum context length exceeded."
        )
      )
      .mockResolvedValueOnce(textReply("Done."));

    const outcome = await runAutonomousCoderTask({
      task: "write a big file",
      sandbox: sandbox as never,
    });

    expect(outcome.kind).toBe("autonomous");
    expect(outcome.summary).toBe("Done.");
    // The retry after compaction keeps the old call (paired result intact) but
    // no longer carries its file payload.
    const retryMessages = runNimAgentChatMock.mock.calls[5][0].messages;
    const firstAssistant = retryMessages.find(
      (m: { role: string }) => m.role === "assistant"
    );
    expect(firstAssistant.tool_calls[0].function.arguments).toBe("{}");
    expect(JSON.stringify(retryMessages)).not.toContain(big);
  });

  it("pauses before the first round when the slice is nearly spent, without calling the model", async () => {
    const sandbox = fakeSandbox();
    runNimAgentChatMock.mockResolvedValue(
      toolCall("w1", "write_file", { path: "index.html", content: "v1" })
    );

    const outcome = await runAutonomousCoderTask({
      task: "build the site",
      sandbox: sandbox as never,
      // 5s left is inside the 10s round reserve: no round may start.
      deadlineAtMs: Date.now() + 5_000,
    });

    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.incomplete).toBe(true);
    expect(outcome.checkpoint?.sliceCount).toBe(1);
    expect(outcome.checkpoint?.writtenPaths).toEqual([]);
    expect(outcome.checkpoint?.roundsRun).toBe(0);
    expect(runNimAgentChatMock).not.toHaveBeenCalled();
    expect(sandbox.writes).toEqual([]);
  });

  it("runs a round, checkpoints the write durably, then pauses at the slice deadline", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      vi.setSystemTime(start);
      const sandbox = fakeSandbox();
      runNimAgentChatMock.mockImplementation(async () => {
        // The model "took" 24s of the 30s slice: the write still fits the
        // 5s tool reserve, but no further round fits the 10s round reserve.
        vi.setSystemTime(start + 24_000);
        return toolCall("w1", "write_file", {
          path: "index.html",
          content: "v1",
        });
      });

      const checkpoints: Array<{ writtenPaths: string[] }> = [];
      const outcome = await runAutonomousCoderTask({
        task: "build the site",
        sandbox: sandbox as never,
        deadlineAtMs: start + 30_000,
        onCheckpoint: checkpoint => {
          checkpoints.push(checkpoint);
        },
      });

      if (outcome.kind !== "autonomous")
        throw new Error("expected autonomous outcome");
      expect(outcome.incomplete).toBe(true);
      expect(outcome.checkpoint?.sliceCount).toBe(1);
      expect(outcome.checkpoint?.writtenPaths).toEqual(["index.html"]);
      expect(outcome.checkpoint?.roundsRun).toBe(1);
      // The write landed (the sandbox records the absolute workspace path),
      // and a checkpoint holding the relative path was persisted after the
      // completed tool batch - before the pause even happened.
      expect(sandbox.writes.map(w => w.path.endsWith("/index.html"))).toEqual([
        true,
      ]);
      expect(checkpoints.length).toBeGreaterThan(0);
      expect(checkpoints[checkpoints.length - 1].writtenPaths).toEqual([
        "index.html",
      ]);
      // The NEXT round never started: the model was called exactly once,
      // clamped to the slice (deadline + remaining-time timeout).
      expect(runNimAgentChatMock).toHaveBeenCalledTimes(1);
      const options = runNimAgentChatMock.mock.calls[0][0];
      expect(options.deadlineAtMs).toBe(start + 30_000);
      expect(options.timeoutMs).toBe(30_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("converts a model timeout thrown at the slice deadline into an incomplete pause, not a failure", async () => {
    runNimAgentChatMock.mockRejectedValueOnce(
      new Error("The coding service ran out of time.")
    );
    const outcome = await runAutonomousCoderTask({
      task: "build the site",
      sandbox: fakeSandbox() as never,
      deadlineAtMs: Date.now() + 30_000,
    });
    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.incomplete).toBe(true);
    expect(outcome.checkpoint?.sliceCount).toBe(1);
  });

  it("resumes from a checkpoint: replays the conversation and continues the task", async () => {
    runNimAgentChatMock.mockResolvedValueOnce(textReply("Finished it."));
    const checkpoint = {
      messages: [
        { role: "user", content: "Build the site" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "write_file", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "Wrote index.html" },
      ],
      writtenPaths: ["index.html"],
      commandsRun: 1,
      roundsRun: 4,
      sliceCount: 2,
    };

    const outcome = await runAutonomousCoderTask({
      task: "build the site",
      sandbox: fakeSandbox() as never,
      checkpoint,
      deadlineAtMs: Date.now() + 120_000,
    });

    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.incomplete).toBeUndefined();
    expect(outcome.summary).toBe("Finished it.");
    expect(outcome.rounds).toBe(5);
    const messages = runNimAgentChatMock.mock.calls[0][0].messages;
    // The stored conversation is replayed, plus the resume prompt.
    expect(messages[0].content).toBe("Build the site");
    const last = messages[messages.length - 1];
    expect(last.role).toBe("user");
    expect(last.content).toContain("Resuming after a time-slice pause");
    expect(last.content).toContain("index.html");
  });

  it("dead-letters instead of slicing forever once the slice cap is reached", async () => {
    const outcome = await runAutonomousCoderTask({
      task: "loop forever",
      sandbox: fakeSandbox() as never,
      checkpoint: {
        messages: [{ role: "user", content: "loop forever" }],
        writtenPaths: [],
        commandsRun: 0,
        roundsRun: 40,
        sliceCount: 20,
      },
      deadlineAtMs: Date.now() + 120_000,
    });
    expect(runNimAgentChatMock).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).toContain("too many time slices");
  });

  it("validates stored checkpoints: strict messages, tolerant scalars", () => {
    const valid = parseCoderCheckpoint({
      messages: [{ role: "user", content: "x" }],
      writtenPaths: ["a.txt"],
      commandsRun: 1,
      roundsRun: 2,
      sliceCount: 1,
    });
    expect(valid?.writtenPaths).toEqual(["a.txt"]);
    expect(valid?.roundsRun).toBe(2);

    // A damaged conversation cannot be replayed - the whole checkpoint is
    // rejected and the task restarts fresh.
    expect(parseCoderCheckpoint(undefined)).toBeUndefined();
    expect(parseCoderCheckpoint(null)).toBeUndefined();
    expect(parseCoderCheckpoint("nope")).toBeUndefined();
    expect(parseCoderCheckpoint({ messages: "nope" })).toBeUndefined();
    expect(parseCoderCheckpoint({ messages: [] })).toBeUndefined();
    expect(
      parseCoderCheckpoint({ messages: [{ role: "user" }] })
    ).toBeUndefined();
    expect(
      parseCoderCheckpoint({ messages: [{ role: "tool", content: "x" }] })
    ).toBeUndefined();
    expect(
      parseCoderCheckpoint({
        messages: [{ role: "mystery", content: "x" }],
      })
    ).toBeUndefined();

    // Scalar bookkeeping is sanitized field-by-field: a slightly damaged
    // counter must not throw away an otherwise resumable conversation.
    const tolerant = parseCoderCheckpoint({
      messages: [{ role: "user", content: "x" }],
      writtenPaths: "a.txt",
      commandsRun: -3,
      roundsRun: 2.9,
      sliceCount: Number.NaN,
    });
    expect(tolerant?.writtenPaths).toEqual([]);
    expect(tolerant?.commandsRun).toBe(0);
    expect(tolerant?.roundsRun).toBe(2);
    expect(tolerant?.sliceCount).toBe(0);
    const mixed = parseCoderCheckpoint({
      messages: [{ role: "user", content: "x" }],
      writtenPaths: ["a.txt", 42, null],
    });
    expect(mixed?.writtenPaths).toEqual(["a.txt"]);
  });

  it("checkpoints a compacted copy without mutating the live conversation", async () => {
    const sandbox = fakeSandbox();
    // A long read result: aggressive compaction would truncate it to 2000
    // chars. The MODEL must still receive it whole on the next request;
    // only the stored resume copy is compacted.
    sandbox.files.read.mockResolvedValue("x".repeat(3_000));
    const seenByModel: number[] = [];
    runNimAgentChatMock
      .mockImplementationOnce(async () =>
        toolCall("r1", "read_file", { path: "big.txt" })
      )
      .mockImplementationOnce(async options => {
        const tool = options.messages.find(
          (m: { role: string }) => m.role === "tool"
        );
        seenByModel.push(
          typeof tool?.content === "string" ? tool.content.length : -1
        );
        return textReply("Done.");
      });
    const checkpoints: Array<{
      messages: Array<{ role: string; content?: unknown }>;
    }> = [];
    const outcome = await runAutonomousCoderTask({
      task: "read the big file",
      sandbox: sandbox as never,
      deadlineAtMs: Date.now() + 120_000,
      onCheckpoint: checkpoint => {
        checkpoints.push(checkpoint);
      },
    });
    expect(outcome.kind).toBe("autonomous");
    const storedTool = checkpoints[0].messages.find(m => m.role === "tool");
    const storedLength =
      typeof storedTool?.content === "string" ? storedTool.content.length : -1;
    // The model received the full unread result...
    expect(seenByModel[0]).toBeGreaterThan(2_500);
    // ...while the stored checkpoint copy was compacted below it.
    expect(storedLength).toBeGreaterThan(0);
    expect(storedLength).toBeLessThan(seenByModel[0]);
  });

  it("settles command effects before checkpointing a command batch, and only then", async () => {
    runNimAgentChatMock
      .mockResolvedValueOnce(toolCall("l1", "list_files", {}))
      .mockResolvedValueOnce(
        toolCall("c2", "run_command", { command: "printf v2 > app.js" })
      )
      .mockResolvedValueOnce(textReply("Done."));
    const settled = vi.fn(async () => {});
    const onCheckpoint = vi.fn(async () => {});
    const outcome = await runAutonomousCoderTask({
      task: "build app.js by command",
      sandbox: fakeSandbox() as never,
      deadlineAtMs: Date.now() + 120_000,
      onCommandsSettled: settled,
      onCheckpoint,
    });
    expect(outcome.kind).toBe("autonomous");
    // The read-only batch needed no settle; the command batch settled
    // exactly once, after the first batch's checkpoint and before its own.
    expect(settled).toHaveBeenCalledTimes(1);
    expect(onCheckpoint).toHaveBeenCalledTimes(2);
    expect(settled.mock.invocationCallOrder[0]).toBeGreaterThan(
      onCheckpoint.mock.invocationCallOrder[0]
    );
    expect(settled.mock.invocationCallOrder[0]).toBeLessThan(
      onCheckpoint.mock.invocationCallOrder[1]
    );
  });

  it("does not advance the checkpoint past a command batch whose effects could not be settled", async () => {
    runNimAgentChatMock
      .mockResolvedValueOnce(
        toolCall("c1", "run_command", { command: "printf v2 > app.js" })
      )
      .mockResolvedValueOnce(textReply("Done."));
    const onCheckpoint = vi.fn(async () => {});
    const outcome = await runAutonomousCoderTask({
      task: "build by command",
      sandbox: fakeSandbox() as never,
      deadlineAtMs: Date.now() + 120_000,
      onCommandsSettled: async () => {
        throw new Error("sync failed");
      },
      onCheckpoint,
    });
    expect(outcome.kind).toBe("autonomous");
    expect(onCheckpoint).not.toHaveBeenCalled();
  });

  it("bounds the single-shot fallback by the slice deadline and pauses when it expires", async () => {
    runNimAgentChatMock.mockRejectedValueOnce(
      new NimToolsUnsupportedError("tools unsupported")
    );
    runNimChatMock.mockRejectedValueOnce(
      new Error("The coding service ran out of time.")
    );
    const deadlineAtMs = Date.now() + 60_000;
    const outcome = await runAutonomousCoderTask({
      task: "build the site",
      sandbox: fakeSandbox() as never,
      deadlineAtMs,
    });
    if (outcome.kind !== "autonomous")
      throw new Error("expected autonomous outcome");
    expect(outcome.incomplete).toBe(true);
    // The fallback request itself carried the slice deadline (bounded
    // timeoutMs + deadlineAtMs), so it could not outlive the slice.
    const options = runNimChatMock.mock.calls[0][0];
    expect(options.deadlineAtMs).toBe(deadlineAtMs);
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(options.timeoutMs).toBeLessThanOrEqual(60_000);
  });
});
