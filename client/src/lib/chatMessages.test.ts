import { describe, expect, it } from "vitest";
import {
  appendLiveTextDelta,
  buildTurnItems,
  dedupeToolActivityMessages,
  groupLiveChatItems,
  parsePersistedToolActivity,
  upsertLiveToolEvent,
  reconcileChatMessages,
  chatWorkflowMode,
  citationsByReplyId,
  AGENT_MODE_MESSAGE_PREFIX,
  CITATIONS_MESSAGE_PREFIX,
  CONTINUATION_PROMPT,
  FOLLOW_UP_MESSAGE_PREFIX,
  TOOL_ACTIVITY_MESSAGE_PREFIX,
  isContinuationPrompt,
  isInternalChatMessage,
  latestFollowUpSuggestions,
  parseFollowUpMessage,
  pendingUserContentForChat,
  type LiveChatEvent,
  type PersistedChatMessage,
  type ToolActivity,
  groupPersistedChatItems,
  hideRecoveredFailures,
} from "./chatMessages";

const toolActivity: ToolActivity = {
  id: "tool-1",
  name: "read_file",
  state: "completed",
  args: { path: "/tmp/a.txt" },
};

const persistedToolMessage = `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify(toolActivity)}`;

describe("connector request activity payload", () => {
  const parse = (connectorsRequest: unknown) => parsePersistedToolActivity(
    TOOL_ACTIVITY_MESSAGE_PREFIX + JSON.stringify({
      ...toolActivity, name: "request_connector_connection", connectorsRequest,
    })
  )?.connectorsRequest;

  it("preserves valid requests and normalizes duplicates and whitespace", () => {
    const request = { toolkits: ["gmail", "github", "vercel"], reason: "Need inbox access" };
    expect(parse(request)).toEqual(request);
    expect(parse({
      toolkits: ["gmail", "github", "gmail", "vercel"], reason: " Need inbox access ",
    })).toEqual(request);
    expect(parse({ toolkits: ["github"] })).toEqual({ toolkits: ["github"] });
  });

  it.each([
    { toolkits: ["gmail", "unknown"] },
    { toolkits: [] },
    { toolkits: "github" },
    { toolkits: ["gmail"], reason: "   " },
    { toolkits: ["gmail"], reason: 123 },
    { toolkits: ["gmail"], reason: "x".repeat(241) },
  ])("drops invalid request %j", request => {
    expect(parse(request)).toBeUndefined();
  });
});

describe("file preview activity payload", () => {
  it("accepts bounded text and raster image previews and rejects invalid payloads", () => {
    const parse = (preview: unknown) => parsePersistedToolActivity(
      `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({ id: "p1", name: "preview_file", state: "completed", args: {}, preview })}`
    )?.preview;
    expect(parse({ fileId: 1, name: "notes.md", path: "docs/notes.md", mimeType: "text/markdown", content: "# Notes", truncated: false })).toEqual({
      fileId: 1, name: "notes.md", path: "docs/notes.md", mimeType: "text/markdown", content: "# Notes", truncated: false,
    });
    expect(parse({ fileId: 2, name: "photo.png", path: "photo.png", mimeType: "image/png", content: "data:image/png;base64,AAAA", truncated: false })?.content).toBe("data:image/png;base64,AAAA");
    expect(parse({ fileId: 3, name: "nested.txt", path: `root/${"nested/".repeat(150)}file.txt`, mimeType: "text/plain", content: "ok", truncated: false })?.path.length).toBeGreaterThan(1_000);
    expect(parse({ fileId: 4, name: "notes.md", path: "notes.md", mimeType: "text/markdown", content: "", truncated: false })?.fileId).toBe(4);
    expect(parse({ fileId: 5, name: "x", path: "x", mimeType: "text/plain", content: "x".repeat(40_001), truncated: false })).toBeUndefined();
    expect(parse({ fileId: 6, name: "x", path: "x", mimeType: "image/svg+xml", content: "data:image/svg+xml;base64,AAAA", truncated: false })).toBeUndefined();
    expect(parse({ fileId: 7, name: "x.png", path: "x.png", mimeType: "image/png", content: `data:image/png;base64,${"A".repeat(5_500_001)}`, truncated: false })).toBeUndefined();
  });
});

describe("dedupeToolActivityMessages", () => {
  const tool = (id: number, state: string) => ({
    id,
    role: "assistant" as const,
    content: `__nova_tool_activity__:${JSON.stringify({ id: `call-${id}`, name: "create_file", state, args: { arguments: "{}" } })}`,
  });
  const plain = (id: number, role: "user" | "assistant" = "user") => ({
    id,
    role,
    content: "hello",
  });

  it("keeps only the latest row per tool activity id", () => {
    const result = dedupeToolActivityMessages([
      plain(1),
      tool(2, "running"),
      tool(3, "running"),
      tool(4, "completed"),
    ]);
    expect(result).toHaveLength(4);
    const collapsed = dedupeToolActivityMessages([
      plain(1),
      tool(2, "running"),
      tool(3, "running"),
      tool(4, "completed"),
      tool(3, "completed"),
    ]);
    expect(collapsed).toHaveLength(4);
    expect(parsePersistedToolActivity(collapsed[1]!.content)!.state).toBe(
      "running"
    );
    expect(parsePersistedToolActivity(collapsed[3]!.content)!.state).toBe(
      "completed"
    );
  });

  it("leaves non-tool messages and single-state tools untouched", () => {
    const input = [plain(1), tool(2, "completed"), plain(3, "assistant")];
    expect(dedupeToolActivityMessages(input)).toEqual(input);
  });

  it("collapses a running row once its final state is persisted", () => {
    const result = dedupeToolActivityMessages([
      tool(2, "running"),
      tool(2, "failed"),
    ]);
    expect(result).toHaveLength(1);
    expect(parsePersistedToolActivity(result[0]!.content)!.state).toBe(
      "failed"
    );
  });
});

describe("chatWorkflowMode", () => {
  it("reads the latest mode marker", () => {
    expect(
      chatWorkflowMode([
        { id: 1, role: "user", content: "hi" },
        {
          id: 2,
          role: "assistant",
          content: `${AGENT_MODE_MESSAGE_PREFIX}chat`,
        },
        {
          id: 3,
          role: "assistant",
          content: `${AGENT_MODE_MESSAGE_PREFIX}plan`,
        },
      ])
    ).toBe("plan");
  });

  it("treats a chat with no assistant turn as new (chat mode)", () => {
    expect(
      chatWorkflowMode([{ id: 1, role: "user", content: "build a site" }])
    ).toBe("chat");
  });

  it("treats an older conversation with no marker as build", () => {
    expect(
      chatWorkflowMode([
        { id: 1, role: "user", content: "hi" },
        { id: 2, role: "assistant", content: "hello" },
      ])
    ).toBe("build");
  });
});

describe("pendingUserContentForChat", () => {
  it("keeps a submitted message visible in its destination chat during navigation", () => {
    const pending = { chatId: "new-chat", content: "Build me a website" };
    expect(pendingUserContentForChat(pending, "new-chat")).toBe(
      "Build me a website"
    );
    expect(pendingUserContentForChat(pending, "another-chat")).toBe("");
    expect(pendingUserContentForChat(pending, undefined)).toBe("");
  });
});

describe("reconcileChatMessages", () => {
  it("keeps the optimistic user bubble until the message is persisted", () => {
    const before: PersistedChatMessage[] = [
      { id: 1, role: "user", content: "older" },
      { id: 2, role: "assistant", content: "answer" },
    ];
    expect(
      reconcileChatMessages(before, 2, "what is 2+2", "", []).userCommitted
    ).toBe(false);

    const after: PersistedChatMessage[] = [
      ...before,
      { id: 3, role: "user", content: "what is 2+2" },
    ];
    expect(
      reconcileChatMessages(after, 2, "what is 2+2", "", []).userCommitted
    ).toBe(true);
  });

  it("keeps the streaming bubble until the reply is persisted", () => {
    const persisted: PersistedChatMessage[] = [
      { id: 1, role: "user", content: "hello" },
    ];
    expect(
      reconcileChatMessages(persisted, 1, "hello", "Nova is", []).replyCommitted
    ).toBe(false);

    const after: PersistedChatMessage[] = [
      ...persisted,
      { id: 2, role: "assistant", content: "Nova is here." },
    ];
    expect(
      reconcileChatMessages(after, 1, "hello", "Nova is here.", [])
        .replyCommitted
    ).toBe(true);
  });

  it("does not treat an internal bookkeeping row as the committed reply", () => {
    const persisted: PersistedChatMessage[] = [
      { id: 1, role: "user", content: "build a site" },
      {
        id: 2,
        role: "assistant",
        content: `${AGENT_MODE_MESSAGE_PREFIX}plan`,
      },
    ];
    // The mode marker is an assistant row, but it is not a reply: the answer
    // still streaming in must keep showing.
    expect(
      reconcileChatMessages(
        persisted,
        1,
        "build a site",
        "Here is the plan",
        []
      ).replyCommitted
    ).toBe(false);
  });

  it("does not treat a repeated prompt as committed by an earlier message", () => {
    const persisted: PersistedChatMessage[] = [
      { id: 1, role: "user", content: "hello" },
      { id: 2, role: "assistant", content: "hi" },
    ];
    // Baseline is the last persisted id; sending "hello" again must not match
    // the earlier id-1 message.
    expect(
      reconcileChatMessages(persisted, 2, "hello", "", []).userCommitted
    ).toBe(false);

    const after: PersistedChatMessage[] = [
      ...persisted,
      { id: 3, role: "user", content: "hello" },
    ];
    expect(reconcileChatMessages(after, 2, "hello", "", []).userCommitted).toBe(
      true
    );
  });

  it("hides a live tool activity once it is persisted in this submission", () => {
    const before: PersistedChatMessage[] = [
      { id: 1, role: "user", content: "read it" },
    ];
    const after: PersistedChatMessage[] = [
      ...before,
      { id: 2, role: "assistant", content: persistedToolMessage },
    ];
    const live: ToolActivity[] = [
      toolActivity,
      { ...toolActivity, id: "tool-2", state: "running" },
    ];
    const { liveActivities } = reconcileChatMessages(
      after,
      1,
      "read it",
      "",
      live
    );
    expect(liveActivities.map(a => a.id)).toEqual(["tool-2"]);
  });

  it("keeps a fresh tool activity that reuses a prior turn's id", () => {
    const persisted: PersistedChatMessage[] = [
      { id: 1, role: "assistant", content: persistedToolMessage },
      { id: 2, role: "user", content: "read it" },
    ];
    const live: ToolActivity[] = [
      toolActivity,
      { ...toolActivity, id: "tool-2", state: "running" },
    ];
    const { liveActivities } = reconcileChatMessages(
      persisted,
      2,
      "read it",
      "",
      live
    );
    expect(liveActivities.map(a => a.id)).toEqual(["tool-1", "tool-2"]);
  });

  it("parses only well-formed persisted tool activity rows", () => {
    expect(parsePersistedToolActivity(persistedToolMessage)).toEqual(
      toolActivity
    );
    expect(parsePersistedToolActivity("plain message")).toBeNull();
    expect(
      parsePersistedToolActivity(`${TOOL_ACTIVITY_MESSAGE_PREFIX}not-json`)
    ).toBeNull();
    expect(
      parsePersistedToolActivity(`${TOOL_ACTIVITY_MESSAGE_PREFIX}{"name":1}`)
    ).toBeNull();
  });

  it("carries the optional detail payload through persistence", () => {
    const withDetail = parsePersistedToolActivity(
      `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "r1",
        name: "research_web",
        state: "completed",
        args: { arguments: "{}" },
        summary: "Researched: topic.",
        detail:
          "Full report body…\n\nAll sources consulted by the researcher:\n1. src - https://src",
      })}`
    );
    expect(withDetail?.detail).toContain("Full report body");
    expect(
      parsePersistedToolActivity(persistedToolMessage)?.detail
    ).toBeUndefined();
  });

  it("carries an embedded generated image, and drops one that is not a bounded image data URI", () => {
    const image = "data:image/png;base64,iVBORw0KGgo=";
    const withImage = parsePersistedToolActivity(
      `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "g1",
        name: "generate_image",
        state: "completed",
        args: { arguments: "{}" },
        image,
      })}`
    );
    expect(withImage?.image).toBe(image);

    const script = parsePersistedToolActivity(
      `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "g2",
        name: "generate_image",
        state: "completed",
        args: {},
        image: "data:text/html,<script>alert(1)</script>",
      })}`
    );
    expect(script?.image).toBeUndefined();

    const oversized = parsePersistedToolActivity(
      `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "g3",
        name: "generate_image",
        state: "completed",
        args: {},
        image: `data:image/png;base64,${"A".repeat(6_000_001)}`,
      })}`
    );
    expect(oversized?.image).toBeUndefined();
  });

  it("rejects non-string or nested args", () => {
    const nested = parsePersistedToolActivity(
      `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "t",
        name: "n",
        state: "completed",
        args: { a: { nested: true } },
      })}`
    );
    expect(nested?.args).toEqual({});

    const arrayArgs = parsePersistedToolActivity(
      `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "t",
        name: "n",
        state: "completed",
        args: ["a", "b"],
      })}`
    );
    expect(arrayArgs?.args).toEqual({});
  });
});

describe("mergeToolActivity", () => {
  const base: ToolActivity = {
    id: "t1",
    name: "code_task",
    state: "running",
    args: {},
  };

  it("appends each fresh running progress note to the log", async () => {
    const { mergeToolActivity } = await import("./chatMessages");
    const step1 = mergeToolActivity(base, {
      ...base,
      detail: "The specialist is listing the workspace files...",
    });
    expect(step1.progressLog).toEqual([
      "The specialist is listing the workspace files...",
    ]);
    const step2 = mergeToolActivity(step1, {
      ...step1,
      detail: "The specialist wrote app.py...",
    });
    expect(step2.progressLog).toEqual([
      "The specialist is listing the workspace files...",
      "The specialist wrote app.py...",
    ]);
    expect(step2.detail).toBe("The specialist wrote app.py...");
  });

  it("does not log a repeated or missing detail", async () => {
    const { mergeToolActivity } = await import("./chatMessages");
    const step1 = mergeToolActivity(base, { ...base, detail: "Working..." });
    const step2 = mergeToolActivity(step1, { ...step1, detail: "Working..." });
    expect(step2.progressLog).toEqual(["Working..."]);
    const bare = mergeToolActivity(step2, { ...step2 });
    expect(bare.progressLog).toEqual(["Working..."]);
  });

  it("drops the log when the tool finishes", async () => {
    const { mergeToolActivity } = await import("./chatMessages");
    const running = mergeToolActivity(base, { ...base, detail: "Working..." });
    const done = mergeToolActivity(running, {
      ...running,
      state: "completed",
      detail: "Final result.",
    });
    expect(done.state).toBe("completed");
    expect(done.progressLog).toBeUndefined();
  });

  it("overwrites a running thinker's accumulated live text instead of logging deltas", async () => {
    const { mergeToolActivity } = await import("./chatMessages");
    const thinker: ToolActivity = {
      id: "th1",
      name: "thinker",
      state: "running",
      args: {},
    };
    const step1 = mergeToolActivity(thinker, {
      ...thinker,
      detail: "The thinker sub-agent is reasoning through the question…",
    });
    const step2 = mergeToolActivity(step1, {
      ...thinker,
      detail: "First thoughts…",
    });
    const step3 = mergeToolActivity(step2, {
      ...thinker,
      detail: "First thoughts… then the analysis.",
    });
    expect(step1.progressLog).toBeUndefined();
    expect(step2.detail).toBe("First thoughts…");
    expect(step2.progressLog).toBeUndefined();
    expect(step3.detail).toBe("First thoughts… then the analysis.");
    expect(step3.progressLog).toBeUndefined();
  });
});

describe("appendLiveTextDelta", () => {
  it("extends the trailing text segment with consecutive deltas", () => {
    const events = appendLiveTextDelta([], "Let me check ");
    const grown = appendLiveTextDelta(events, "that for you.");
    expect(grown).toEqual([
      { kind: "text", content: "Let me check that for you." },
    ]);
  });

  it("starts a new segment when a tool call separates the text bursts", () => {
    let events = appendLiveTextDelta([], "Checking that now.");
    events = upsertLiveToolEvent(events, {
      id: "t-1",
      name: "read_file",
      state: "running",
      args: {},
    });
    events = appendLiveTextDelta(events, "Here is what I found.");
    expect(events.map(event => event.kind)).toEqual(["text", "tool", "text"]);
    expect(events[2]).toEqual({
      kind: "text",
      content: "Here is what I found.",
    });
  });

  it("ignores empty deltas", () => {
    const events = [{ kind: "text" as const, content: "hello" }];
    expect(appendLiveTextDelta(events, "")).toBe(events);
  });
});

describe("upsertLiveToolEvent", () => {
  const firstSighting = {
    id: "t-1",
    name: "read_file",
    state: "running" as const,
    args: {},
  };

  it("appends a new tool after the text that announced it, keeping arrival order", () => {
    let events = appendLiveTextDelta([], "One moment.");
    events = upsertLiveToolEvent(events, firstSighting);
    expect(events).toEqual([
      { kind: "text", content: "One moment." },
      {
        kind: "tool",
        activity: expect.objectContaining({ id: "t-1", state: "running" }),
      },
    ]);
  });

  it("merges a state update in place instead of moving the tool", () => {
    let events = appendLiveTextDelta([], "Looking.");
    events = upsertLiveToolEvent(events, firstSighting);
    events = upsertLiveToolEvent(events, {
      id: "t-2",
      name: "run_bash",
      state: "running",
      args: {},
    });
    events = appendLiveTextDelta(events, "Almost done.");
    events = upsertLiveToolEvent(events, {
      ...firstSighting,
      state: "completed",
      detail: "done",
    });
    expect(events.map(event => event.kind)).toEqual([
      "text",
      "tool",
      "tool",
      "text",
    ]);
    expect(events[1]).toMatchObject({
      kind: "tool",
      activity: { id: "t-1", state: "completed" },
    });
    expect(events[3]).toEqual({ kind: "text", content: "Almost done." });
  });

  it("accumulates progress notes on a running tool like the previous accumulator did", () => {
    let events = upsertLiveToolEvent([], firstSighting);
    events = upsertLiveToolEvent(events, {
      ...firstSighting,
      detail: "step one",
    });
    events = upsertLiveToolEvent(events, {
      ...firstSighting,
      detail: "step two",
    });
    const tool = events[0] as {
      kind: "tool";
      activity: { progressLog?: string[] };
    };
    expect(tool.activity.progressLog).toEqual(["step one", "step two"]);
  });
});

describe("groupLiveChatItems", () => {
  const liveTool = (
    id: string,
    state: "running" | "completed" = "running"
  ): ToolActivity => ({ id, name: "read_file", state, args: {} });

  it("keeps every text segment exactly where it arrived, folding tool stretches into runs", () => {
    let events = appendLiveTextDelta([], "Let me check that.");
    events = upsertLiveToolEvent(events, liveTool("t-1"));
    events = upsertLiveToolEvent(events, liveTool("t-2"));
    events = appendLiveTextDelta(events, "Here is what I found.");
    const items = groupLiveChatItems(events);
    expect(items.map(item => item.kind)).toEqual(["text", "toolRun", "text"]);
    expect(items[0]).toEqual({ kind: "text", content: "Let me check that." });
    expect(
      items[1].kind === "toolRun" && items[1].activities.map(a => a.id)
    ).toEqual(["t-1", "t-2"]);
    expect(items[2]).toEqual({
      kind: "text",
      content: "Here is what I found.",
    });
  });

  it("returns nothing for an empty transcript", () => {
    expect(groupLiveChatItems([])).toEqual([]);
  });
});

describe("buildTurnItems", () => {
  const userRow: PersistedChatMessage = {
    id: 1,
    role: "user",
    content: "Tidy my files",
  };
  const toolRow = (
    id: string,
    state: "running" | "completed",
    messageId: number
  ): PersistedChatMessage => ({
    id: messageId,
    role: "assistant",
    content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({ id, name: "read_file", state, args: {} })}`,
  });
  /** Text saying "Let me check that.", the tool it announced, then more text. */
  const liveTurn = (): LiveChatEvent[] => {
    let events = appendLiveTextDelta([], "Let me check that.");
    events = upsertLiveToolEvent(events, {
      id: "t-1",
      name: "read_file",
      state: "running",
      args: {},
    });
    return appendLiveTextDelta(events, "Found two files.");
  };

  it("keeps an intro line above the tools it announced", () => {
    const items = buildTurnItems({
      messages: [userRow],
      liveEvents: liveTurn(),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    expect(items.map(item => item.kind)).toEqual([
      "user",
      "reply",
      "toolRun",
      "reply",
    ]);
    expect(items[0]).toEqual({
      kind: "user",
      key: "user-1",
      messageId: 1,
      content: "Tidy my files",
      pending: false,
      createdAt: null,
    });
    expect(items[1]).toEqual({
      kind: "reply",
      key: "live-reply-0",
      messageId: 0,
      content: "Let me check that.",
      live: true,
    });
    expect(items[2].kind === "toolRun" && items[2].activities[0].id).toBe(
      "t-1"
    );
    expect(items[3]).toEqual({
      kind: "reply",
      key: "live-reply-2",
      messageId: 0,
      content: "Found two files.",
      live: true,
    });
  });

  it("draws each tool once, from the ledger row the poller delivered", () => {
    const items = buildTurnItems({
      messages: [userRow, toolRow("t-1", "completed", 2)],
      liveEvents: liveTurn(),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    const runs = items.filter(item => item.kind === "toolRun");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      live: false,
      activities: [expect.objectContaining({ id: "t-1", state: "completed" })],
    });
  });

  it("keeps the live thinking block ahead of a slower persisted ledger row", () => {
    // Thinking streams on a fast beat and is persisted on a slower one, so a
    // poll can deliver a shorter row while the live copy holds more text.
    const ledgerRow: PersistedChatMessage = {
      id: 2,
      role: "assistant",
      content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "thinking-1",
        name: "thinking",
        state: "running",
        args: {},
        detail: "Weighing the options",
      })}`,
    };
    const items = buildTurnItems({
      messages: [userRow, ledgerRow],
      liveEvents: upsertLiveToolEvent([], {
        id: "thinking-1",
        name: "thinking",
        state: "running",
        args: {},
        detail: "Weighing the options, then ruling out the second one",
      }),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    const runs = items.filter(item => item.kind === "toolRun");
    expect(runs).toHaveLength(1);
    // Rendered where the ledger put it, but with the fresher live text.
    expect(runs[0]).toMatchObject({
      live: false,
      activities: [
        expect.objectContaining({
          id: "thinking-1",
          detail: "Weighing the options, then ruling out the second one",
        }),
      ],
    });
  });

  it("still prefers the ledger row when it is the newer thinking state", () => {
    const ledgerRow: PersistedChatMessage = {
      id: 2,
      role: "assistant",
      content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "thinking-1",
        name: "thinking",
        state: "completed",
        args: {},
        detail: "Full reasoning, settled round.",
        summary: "The model's thinking for this step.",
      })}`,
    };
    const items = buildTurnItems({
      messages: [userRow, ledgerRow],
      liveEvents: upsertLiveToolEvent([], {
        id: "thinking-1",
        name: "thinking",
        state: "running",
        args: {},
        detail: "Partial reasoning",
      }),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    const runs = items.filter(item => item.kind === "toolRun");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      live: false,
      activities: [expect.objectContaining({ state: "completed" })],
    });
  });

  it("keeps the live thinker stream ahead of a slower running ledger row", () => {
    // The thinker publishes accumulated text on a fast beat; a poll can
    // deliver an older running row whose shorter detail would roll the
    // panel back if it won.
    const ledgerRow: PersistedChatMessage = {
      id: 2,
      role: "assistant",
      content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "thinker-1",
        name: "thinker",
        state: "running",
        args: {},
        detail: "First thoughts…",
      })}`,
    };
    const items = buildTurnItems({
      messages: [userRow, ledgerRow],
      liveEvents: upsertLiveToolEvent([], {
        id: "thinker-1",
        name: "thinker",
        state: "running",
        args: {},
        detail: "First thoughts… then the analysis.",
      }),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    const runs = items.filter(item => item.kind === "toolRun");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      live: false,
      activities: [
        expect.objectContaining({
          detail: "First thoughts… then the analysis.",
        }),
      ],
    });
  });

  it("prefers the settled thinker ledger row over a stale live copy", () => {
    const ledgerRow: PersistedChatMessage = {
      id: 2,
      role: "assistant",
      content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
        id: "thinker-1",
        name: "thinker",
        state: "completed",
        args: {},
        detail: "The complete analysis, settled.",
      })}`,
    };
    const items = buildTurnItems({
      messages: [userRow, ledgerRow],
      liveEvents: upsertLiveToolEvent([], {
        id: "thinker-1",
        name: "thinker",
        state: "running",
        args: {},
        detail: "The complete analysis, settled, plus stale live text",
      }),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    const runs = items.filter(item => item.kind === "toolRun");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      live: false,
      activities: [
        expect.objectContaining({
          state: "completed",
          detail: "The complete analysis, settled.",
        }),
      ],
    });
  });

  it("hands a persisted text segment over to its ledger row in order", () => {
    const items = buildTurnItems({
      messages: [
        userRow,
        { id: 2, role: "assistant", content: "Let me check that." },
        toolRow("t-1", "completed", 3),
      ],
      liveEvents: liveTurn(),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    expect(items.map(item => item.kind)).toEqual([
      "user",
      "reply",
      "toolRun",
      "reply",
    ]);
    expect(items[1]).toEqual({
      kind: "reply",
      key: "reply-2",
      messageId: 2,
      content: "Let me check that.",
      live: false,
      createdAt: null,
    });
    expect(items[2].kind === "toolRun" && items[2].live).toBe(false);
    expect(items[3]).toEqual({
      kind: "reply",
      key: "live-reply-2",
      messageId: 0,
      content: "Found two files.",
      live: true,
    });
  });

  it("renders a run this browser never streamed from the ledger alone", () => {
    const items = buildTurnItems({
      messages: [
        userRow,
        toolRow("t-1", "completed", 2),
        { id: 3, role: "assistant", content: "Sorted both files." },
      ],
      liveEvents: [],
      pendingUserContent: "",
      userCommitted: false,
    });
    expect(items.map(item => item.kind)).toEqual(["user", "toolRun", "reply"]);
    expect(items[2]).toEqual({
      kind: "reply",
      key: "reply-3",
      messageId: 3,
      content: "Sorted both files.",
      live: false,
      createdAt: null,
    });
  });

  it("keeps user rows interleaved with their turns instead of hoisting them to the top", () => {
    const items = buildTurnItems({
      messages: [
        { id: 1, role: "user", content: "First ask" },
        { id: 2, role: "assistant", content: "First reply" },
        { id: 3, role: "user", content: "Second ask" },
        toolRow("t-2", "completed", 4),
        { id: 5, role: "assistant", content: "Second reply" },
      ],
      liveEvents: [],
      pendingUserContent: "",
      userCommitted: false,
    });
    expect(items.map(item => item.kind)).toEqual([
      "user",
      "reply",
      "user",
      "toolRun",
      "reply",
    ]);
    expect(items[2]).toMatchObject({ kind: "user", content: "Second ask" });
  });

  it("drops a superseded live segment once the closing reply lands", () => {
    const items = buildTurnItems({
      messages: [
        userRow,
        toolRow("t-1", "completed", 2),
        { id: 3, role: "assistant", content: "All sorted." },
      ],
      liveEvents: liveTurn(),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    expect(items.map(item => item.kind)).toEqual(["user", "toolRun", "reply"]);
    expect(items.filter(item => item.kind === "reply" && item.live)).toEqual(
      []
    );
    expect(items[2]).toEqual({
      kind: "reply",
      key: "reply-3",
      messageId: 3,
      content: "All sorted.",
      live: false,
      createdAt: null,
    });
  });

  it("puts a live narration line above the tool row that already landed", () => {
    // Mid-round the ledger holds the tool row (it persists on every state
    // change) while the line that announced it persists only at round end.
    // The narrated line must still render above the tool it announced, or the
    // turn reads as if the tool ran before Nova said anything.
    const live = upsertLiveToolEvent(
      appendLiveTextDelta([], "Let me check that."),
      { id: "t-1", name: "read_file", state: "running", args: {} }
    );
    const items = buildTurnItems({
      messages: [userRow, toolRow("t-1", "running", 2)],
      liveEvents: live,
      pendingUserContent: "Tidy my files",
      userCommitted: true,
      streaming: true,
    });
    expect(items.map(item => item.kind)).toEqual([
      "user",
      "reply",
      "toolRun",
    ]);
    expect(items[1]).toEqual({
      kind: "reply",
      key: "live-reply-0",
      messageId: 0,
      content: "Let me check that.",
      live: true,
    });
    expect(items[2].kind === "toolRun" && items[2].activities[0].id).toBe("t-1");
  });

  it("keeps the optimistic user bubble until the row is persisted", () => {
    const items = buildTurnItems({
      messages: [],
      liveEvents: [],
      pendingUserContent: "Tidy my files",
      userCommitted: false,
    });
    expect(items).toEqual([
      {
        kind: "user",
        key: "user-pending",
        messageId: 0,
        content: "Tidy my files",
        pending: true,
      },
    ]);
  });

  it("hands a live segment to its attributed team-chat row", () => {
    const items = buildTurnItems({
      messages: [
        userRow,
        { id: 2, role: "assistant", content: "[Mira] Found two files." },
      ],
      liveEvents: appendLiveTextDelta([], "Found two files."),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    // The live stream carries no [Mira] prefix; it still hands over instead
    // of duplicating below the persisted copy.
    expect(items.map(item => item.kind)).toEqual(["user", "reply"]);
    expect(items[1]).toEqual({
      kind: "reply",
      key: "reply-2",
      messageId: 2,
      content: "[Mira] Found two files.",
      live: false,
      createdAt: null,
    });
  });

  it("hands each teammate's segment to its attributed row in order", () => {
    let events = appendLiveTextDelta([], "Drafting the shortlist.");
    events = upsertLiveToolEvent(events, {
      id: "t-mira",
      name: "read_file",
      state: "completed",
      args: {},
    });
    events = appendLiveTextDelta(events, "Here is the final shortlist.");
    const items = buildTurnItems({
      messages: [
        userRow,
        { id: 2, role: "assistant", content: "[Mira] Drafting the shortlist." },
        toolRow("t-mira", "completed", 3),
        {
          id: 4,
          role: "assistant",
          content: "[Pip] Here is the final shortlist.",
        },
      ],
      liveEvents: events,
      pendingUserContent: "Find venues",
      userCommitted: true,
    });
    expect(items.map(item => item.kind)).toEqual([
      "user",
      "reply",
      "toolRun",
      "reply",
    ]);
    expect(items[1]).toMatchObject({
      kind: "reply",
      live: false,
      content: "[Mira] Drafting the shortlist.",
    });
    expect(items[3]).toMatchObject({
      kind: "reply",
      live: false,
      content: "[Pip] Here is the final shortlist.",
    });
  });

  it("keeps the streaming reply visible while the run is live", () => {
    const items = buildTurnItems({
      messages: [
        userRow,
        { id: 2, role: "assistant", content: "Let me check that." },
      ],
      liveEvents: appendLiveTextDelta([], "Here is the answer"),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
      streaming: true,
    });
    // The interim narration is the last ledger row, but the segment still
    // arriving is not a superseded draft - it must not blink out.
    expect(items.map(item => item.kind)).toEqual(["user", "reply", "reply"]);
    expect(items[2]).toEqual({
      kind: "reply",
      key: "live-reply-0",
      messageId: 0,
      content: "Here is the answer",
      live: true,
    });
  });

  it("drops an unmatched segment once the run has settled", () => {
    const items = buildTurnItems({
      messages: [
        userRow,
        { id: 2, role: "assistant", content: "Let me check that." },
      ],
      liveEvents: appendLiveTextDelta([], "Here is the answer"),
      pendingUserContent: "Tidy my files",
      userCommitted: true,
    });
    expect(items.filter(item => item.live)).toEqual([]);
  });
});

describe("groupPersistedChatItems", () => {
  const toolRow = (
    id: string,
    state: "completed" | "running" = "completed",
    messageId: number
  ) => ({
    id: messageId,
    role: "assistant" as const,
    content: `__nova_tool_activity__:{"id":"${id}","name":"read_file","state":"${state}","args":{}}`,
  });

  it("folds consecutive tool rows into a single toolRun item in order", () => {
    const items = groupPersistedChatItems([
      { id: 1, role: "user", content: "Please tidy up" },
      toolRow("t-1", "completed", 2),
      toolRow("t-2", "completed", 3),
      { id: 4, role: "assistant", content: "All done" },
    ]);
    expect(items).toEqual([
      {
        kind: "message",
        message: { id: 1, role: "user", content: "Please tidy up" },
      },
      {
        kind: "toolRun",
        activities: [
          {
            id: "t-1",
            name: "read_file",
            state: "completed",
            args: {},
            summary: undefined,
            detail: undefined,
          },
          {
            id: "t-2",
            name: "read_file",
            state: "completed",
            args: {},
            summary: undefined,
            detail: undefined,
          },
        ],
      },
      {
        kind: "message",
        message: { id: 4, role: "assistant", content: "All done" },
      },
    ]);
  });

  it("keeps tool stretches separated by a message as distinct groups", () => {
    const items = groupPersistedChatItems([
      toolRow("t-1", "completed", 1),
      { id: 2, role: "user", content: "And now this" },
      toolRow("t-2", "completed", 3),
    ]);
    expect(items.map(item => item.kind)).toEqual([
      "toolRun",
      "message",
      "toolRun",
    ]);
    expect(items[0].kind === "toolRun" && items[0].activities[0].id).toBe(
      "t-1"
    );
    expect(items[2].kind === "toolRun" && items[2].activities[0].id).toBe(
      "t-2"
    );
  });

  it("returns an empty list for an empty transcript and passes plain messages through untouched", () => {
    expect(groupPersistedChatItems([])).toEqual([]);
    const items = groupPersistedChatItems([
      { id: 1, role: "assistant", content: "Hi" },
    ]);
    expect(items).toEqual([
      { kind: "message", message: { id: 1, role: "assistant", content: "Hi" } },
    ]);
  });
});

describe("parseFollowUpMessage", () => {
  const row = (payload: unknown) =>
    `${FOLLOW_UP_MESSAGE_PREFIX}${JSON.stringify(payload)}`;

  it("parses a valid marker row back into its suggestions", () => {
    expect(parseFollowUpMessage(row(["Deploy the site"]))).toEqual([
      "Deploy the site",
    ]);
    expect(
      parseFollowUpMessage(row(["Deploy the site", "Add a contact form"]))
    ).toEqual(["Deploy the site", "Add a contact form"]);
  });

  it("returns null for other rows and broken payloads", () => {
    expect(parseFollowUpMessage("hello")).toBeNull();
    expect(
      parseFollowUpMessage(`${FOLLOW_UP_MESSAGE_PREFIX}not json`)
    ).toBeNull();
    expect(parseFollowUpMessage(row({ suggestions: ["x"] }))).toBeNull();
    expect(parseFollowUpMessage(row([]))).toBeNull();
    expect(parseFollowUpMessage(row(["   ", ""]))).toBeNull();
  });

  it("mirrors the server normalization: trims, de-dupes and caps at three", () => {
    expect(
      parseFollowUpMessage(
        row(["  Deploy the site ", "deploy the SITE", "", "Ship it", "A", "B"])
      )
    ).toEqual(["Deploy the site", "Ship it", "A"]);
  });
});

describe("latestFollowUpSuggestions", () => {
  const followUpRow = (
    id: number,
    suggestions: string[]
  ): PersistedChatMessage => ({
    id,
    role: "assistant",
    content: `${FOLLOW_UP_MESSAGE_PREFIX}${JSON.stringify(suggestions)}`,
  });

  it("returns the newest reply's suggestions", () => {
    expect(
      latestFollowUpSuggestions([
        { id: 1, role: "user", content: "Build my site" },
        { id: 2, role: "assistant", content: "The site is built." },
        followUpRow(3, ["Deploy the site", "Add a contact form"]),
      ])
    ).toEqual(["Deploy the site", "Add a contact form"]);
  });

  it("skips internal rows that land after the marker", () => {
    // The preparing-next-turn activity run is persisted after the marker.
    expect(
      latestFollowUpSuggestions([
        { id: 1, role: "user", content: "Build my site" },
        { id: 2, role: "assistant", content: "The site is built." },
        followUpRow(3, ["Deploy the site"]),
        {
          id: 4,
          role: "assistant",
          content: `${TOOL_ACTIVITY_MESSAGE_PREFIX}${JSON.stringify({
            id: "prep-1",
            name: "preparing_next_turn",
            state: "completed",
            args: {},
          })}`,
        },
      ])
    ).toEqual(["Deploy the site"]);
  });

  it("goes stale the moment the user replies again", () => {
    expect(
      latestFollowUpSuggestions([
        { id: 1, role: "user", content: "Build my site" },
        { id: 2, role: "assistant", content: "The site is built." },
        followUpRow(3, ["Deploy the site"]),
        { id: 4, role: "user", content: "Actually, change the colors" },
      ])
    ).toEqual([]);
  });

  it("treats a user message that looks like a marker row as a reply too", () => {
    expect(
      latestFollowUpSuggestions([
        { id: 1, role: "user", content: "Build my site" },
        { id: 2, role: "assistant", content: "The site is built." },
        followUpRow(3, ["Deploy the site"]),
        {
          id: 4,
          role: "user",
          content: `${FOLLOW_UP_MESSAGE_PREFIX}["sneaky"]`,
        },
      ])
    ).toEqual([]);
  });

  it("does not borrow an older turn's suggestions for a newer reply", () => {
    expect(
      latestFollowUpSuggestions([
        { id: 1, role: "user", content: "Build my site" },
        { id: 2, role: "assistant", content: "The site is built." },
        followUpRow(3, ["Deploy the site"]),
        { id: 4, role: "user", content: "Now tweak the header" },
        { id: 5, role: "assistant", content: "Header tweaked." },
      ])
    ).toEqual([]);
  });

  it("returns nothing for an empty or marker-less ledger", () => {
    expect(latestFollowUpSuggestions([])).toEqual([]);
    expect(
      latestFollowUpSuggestions([
        { id: 1, role: "user", content: "hi" },
        { id: 2, role: "assistant", content: "hello" },
      ])
    ).toEqual([]);
  });

  it("ignores malformed marker rows", () => {
    expect(
      latestFollowUpSuggestions([
        { id: 1, role: "user", content: "hi" },
        { id: 2, role: "assistant", content: "hello" },
        { id: 3, role: "assistant", content: `${FOLLOW_UP_MESSAGE_PREFIX}[]` },
      ])
    ).toEqual([]);
  });
});

describe("isInternalChatMessage", () => {
  it("treats follow-up marker rows as internal", () => {
    expect(
      isInternalChatMessage(`${FOLLOW_UP_MESSAGE_PREFIX}["Deploy it"]`)
    ).toBe(true);
    expect(isInternalChatMessage("Deploy it")).toBe(false);
  });
});

describe("isContinuationPrompt", () => {
  it("matches only the exact automatic-continuation turn", () => {
    expect(isContinuationPrompt(CONTINUATION_PROMPT)).toBe(true);
    expect(isContinuationPrompt(`  ${CONTINUATION_PROMPT}\n`)).toBe(true);
    expect(isContinuationPrompt("continue")).toBe(false);
    expect(isContinuationPrompt("Build my site")).toBe(false);
  });
});

describe("hideRecoveredFailures", () => {
  const call = (
    id: string,
    state: ToolActivity["state"],
    command = "npm test"
  ): ToolActivity => ({
    id,
    name: "run_bash",
    state,
    args: { arguments: JSON.stringify({ command }) },
  });
  const run = (...activities: ToolActivity[]) => ({
    kind: "toolRun" as const,
    key: `run-${activities[0]!.id}`,
    activities,
    live: false,
  });
  const ids = (items: ReturnType<typeof hideRecoveredFailures>) =>
    items.flatMap(item => (item.kind === "toolRun" ? item.activities : [])).map(a => a.id);

  it("hides a failure the same call recovered from, even across narration", () => {
    const items = [
      run(call("a", "failed")),
      { kind: "reply" as const, key: "r", messageId: 1, content: "retrying", live: false },
      run(call("b", "completed")),
    ];
    expect(ids(hideRecoveredFailures(items))).toEqual(["b"]);
  });

  it("keeps a failure with no successful retry", () => {
    const items = [run(call("a", "failed")), run(call("b", "failed"))];
    expect(ids(hideRecoveredFailures(items))).toEqual(["a", "b"]);
  });

  it("keeps a failure whose later attempt used different arguments", () => {
    const items = [
      run(call("a", "failed", "npm test")),
      run(call("b", "completed", "npm run lint")),
    ];
    expect(ids(hideRecoveredFailures(items))).toEqual(["a", "b"]);
  });

  it("never matches arguments that may be truncated in the preview", () => {
    const long = "x".repeat(500);
    const withArgs = (id: string, state: ToolActivity["state"], tail: string): ToolActivity => ({
      id,
      name: "create_file",
      state,
      args: { arguments: long + tail },
    });
    const items = [
      run(withArgs("a", "failed", "A")),
      run(withArgs("b", "completed", "B")),
    ];
    expect(ids(hideRecoveredFailures(items))).toEqual(["a", "b"]);
  });

  it("keeps a failure when a sub-agent's identical call succeeds", () => {
    const delegated = (id: string, state: ToolActivity["state"]): ToolActivity => ({
      ...call(id, state),
      owner: "coding-specialist",
    });
    const items = [run(call("a", "failed")), run(delegated("b", "completed"))];
    expect(ids(hideRecoveredFailures(items))).toEqual(["a", "b"]);
  });

  it("resets recovery state at each user turn", () => {
    const user = (id: number) => ({
      kind: "user" as const,
      key: `user-${id}`,
      messageId: id,
      content: "go",
      pending: false,
    });
    const items = [
      user(1),
      run(call("a", "failed")),
      user(2),
      run(call("b", "completed")),
    ];
    expect(ids(hideRecoveredFailures(items))).toEqual(["a", "b"]);
  });

  it("returns the same items when nothing recovered", () => {
    const items = [run(call("a", "completed"))];
    expect(hideRecoveredFailures(items)).toBe(items);
  });
});

describe("citationsByReplyId", () => {
  const citationsRow = (replyId: number, urls: string[]) =>
    `${CITATIONS_MESSAGE_PREFIX}${JSON.stringify({
      replyId,
      citations: urls.map(url => ({
        url,
        title: url.replace("https://", ""),
      })),
    })}`;

  it("attaches a citations row to the reply written just above it", () => {
    const byReply = citationsByReplyId([
      { id: 1, role: "user", content: "what is Nova?" },
      { id: 2, role: "assistant", content: "Nova is an agent." },
      { id: 3, role: "assistant", content: citationsRow(2, ["https://a.example"]) },
    ]);
    expect(byReply.get(2)).toEqual([
      { url: "https://a.example", title: "a.example" },
    ]);
    expect(byReply.size).toBe(1);
  });

  it("keeps each turn's list on its own reply", () => {
    const byReply = citationsByReplyId([
      { id: 1, role: "user", content: "first" },
      { id: 2, role: "assistant", content: "one" },
      { id: 3, role: "assistant", content: citationsRow(2, ["https://a.example"]) },
      { id: 4, role: "user", content: "second" },
      { id: 5, role: "assistant", content: "two" },
      { id: 6, role: "assistant", content: citationsRow(5, ["https://b.example"]) },
    ]);
    expect(byReply.get(2)![0].url).toBe("https://a.example");
    expect(byReply.get(5)![0].url).toBe("https://b.example");
  });

  it("keeps a reply's sources when another message lands before its row", () => {
    // Overlapping sends: run A saves its reply, a new user message arrives,
    // then A's citations row is written. The row names A's reply, so the
    // list stays with A instead of vanishing at the user-message boundary.
    const byReply = citationsByReplyId([
      { id: 1, role: "user", content: "first question" },
      { id: 2, role: "assistant", content: "first answer" },
      { id: 3, role: "user", content: "second question" },
      { id: 4, role: "assistant", content: citationsRow(2, ["https://a.example"]) },
      { id: 5, role: "assistant", content: "second answer" },
    ]);
    expect(byReply.get(2)![0].url).toBe("https://a.example");
    expect(byReply.has(5)).toBe(false);
  });

  it("never lets user text fabricate or replace a reply's sources", () => {
    const byReply = citationsByReplyId([
      { id: 1, role: "user", content: "what is Nova?" },
      { id: 2, role: "assistant", content: "Nova is an agent." },
      { id: 3, role: "assistant", content: citationsRow(2, ["https://a.example"]) },
      // The user's own words, even shaped like a citations row: it must stay
      // a user message and leave reply 2's genuine sources untouched.
      { id: 4, role: "user", content: citationsRow(2, ["https://evil.example"]) },
    ]);
    expect(byReply.get(2)).toEqual([
      { url: "https://a.example", title: "a.example" },
    ]);
    expect(byReply.size).toBe(1);
  });

  it("does not attach a row to a user message", () => {
    const byReply = citationsByReplyId([
      { id: 1, role: "user", content: "hi" },
      { id: 2, role: "assistant", content: citationsRow(1, ["https://a.example"]) },
    ]);
    // The row names reply 1, which is a user row: nothing renders under it,
    // and the entry is inert because no reply row carries that id.
    expect(byReply.get(2)).toBeUndefined();
    expect(byReply.get(1)).toEqual([
      { url: "https://a.example", title: "a.example" },
    ]);
  });

  it("ignores a malformed citations row instead of throwing", () => {
    const byReply = citationsByReplyId([
      { id: 1, role: "assistant", content: "answer" },
      { id: 2, role: "assistant", content: `${CITATIONS_MESSAGE_PREFIX}not json` },
    ]);
    expect(byReply.size).toBe(0);
  });

  it("treats a user message opening with the marker as ordinary user text", () => {
    expect(isInternalChatMessage(citationsRow(2, ["https://a.example"]), "user")).toBe(false);
    expect(isInternalChatMessage(citationsRow(2, ["https://a.example"]), "assistant")).toBe(true);
  });
});

describe("browser recording activity payload", () => {
  it.each(["12345678-1234-4234-8234-123456789abc", "../../tmp/a.mp4", "data:video/mp4;base64,AAAA", 123, null])("validates the opaque recording ID %s", browserRecordingId => {
    const parsed = parsePersistedToolActivity(TOOL_ACTIVITY_MESSAGE_PREFIX + JSON.stringify({ ...toolActivity, name: "browse", browserRecordingId }));
    expect(parsed?.browserRecordingId).toBe(browserRecordingId === "12345678-1234-4234-8234-123456789abc" ? browserRecordingId : undefined);
  });
});
