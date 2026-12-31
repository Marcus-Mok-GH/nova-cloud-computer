import { describe, expect, it, vi } from "vitest";

const appendChatMessageForUser = vi.fn(async () => ({ id: 1 }));

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  appendChatMessageForUser,
}));

const {
  AGENT_MODE_MESSAGE_PREFIX,
  START_BUILD_TOOL,
  START_PLANNING_TOOL,
  buildBuildModeInstruction,
  buildChatModePromptBlock,
  chatModeAllowsTool,
  readAgentModeMarker,
  recordAgentMode,
  resolveAgentMode,
} = await import("./agentMode");

describe("readAgentModeMarker", () => {
  it("returns null when the chat has no marker", () => {
    expect(
      readAgentModeMarker([
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ])
    ).toBeNull();
  });

  it("reads the latest marker, ignoring non-mode rows", () => {
    expect(
      readAgentModeMarker([
        { role: "assistant", content: `${AGENT_MODE_MESSAGE_PREFIX}chat` },
        { role: "user", content: "do something" },
        { role: "assistant", content: `${AGENT_MODE_MESSAGE_PREFIX}build` },
      ])
    ).toBe("build");
  });

  it("falls back to chat for an unrecognised marker value", () => {
    expect(
      readAgentModeMarker([
        { role: "assistant", content: `${AGENT_MODE_MESSAGE_PREFIX}wat` },
      ])
    ).toBe("chat");
  });
});

describe("resolveAgentMode", () => {
  it("starts a chat with no assistant turn in chat mode", () => {
    expect(
      resolveAgentMode([{ role: "user", content: "build me a site" }])
    ).toEqual({ mode: "chat", isNewChat: true, fromPlan: false });
  });

  it("keeps an existing conversation without a marker in build mode", () => {
    expect(
      resolveAgentMode([
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "and now?" },
      ])
    ).toEqual({ mode: "build", isNewChat: false, fromPlan: false });
  });

  it("honours chat and build markers", () => {
    expect(
      resolveAgentMode([
        { role: "assistant", content: `${AGENT_MODE_MESSAGE_PREFIX}chat` },
      ]).mode
    ).toBe("chat");
    expect(
      resolveAgentMode([
        { role: "assistant", content: `${AGENT_MODE_MESSAGE_PREFIX}build` },
      ]).mode
    ).toBe("build");
  });

  it("does not treat a plan marker alone as user approval", () => {
    expect(
      resolveAgentMode([
        { role: "assistant", content: `${AGENT_MODE_MESSAGE_PREFIX}plan` },
      ])
    ).toEqual({ mode: "chat", isNewChat: false, fromPlan: false });
  });
});

describe("chatModeAllowsTool", () => {
  it("allows research, both transition tools, and direct image generation", () => {
    for (const name of [
      "end_turn",
      "list_workspace",
      "read_file",
      "search_memories",
      "read_memory",
      "read_skill",
      "solve_equation",
      "research_web",
      "browse",
      "thinker",
      "request_connector_connection",
      START_PLANNING_TOOL,
      START_BUILD_TOOL,
      // A first-turn request for a picture or a presentation is the whole
      // ask, so chat mode may create one directly instead of routing through
      // plan approval.
      "generate_image",
      // The whole automation family is the same exception: creating,
      // listing, editing or deleting the automation the user named is the
      // whole ask, bounded by each tool's own checks.
      "schedule_automation",
      "list_automations",
      "edit_automation",
      "delete_automation",
      "generate_presentation",
      "edit_presentation",
      "export_presentation",
    ])
      expect(chatModeAllowsTool(name)).toBe(true);
    for (const name of [
      "create_file",
      "edit_file",
      "delete_file",
      "create_folder",
      "editor",
      "run_bash",
      "run_vm_task",
      "deploy_website",
      "create_plan",
      "edit_plan",
      "save_memory",
      "github",
      "some_future_write_tool",
    ])
      expect(chatModeAllowsTool(name)).toBe(false);
  });
});

describe("mode instructions", () => {
  it("frames chat mode around researching and the model's route choice", () => {
    const block = buildChatModePromptBlock();
    expect(block).toContain("[CHAT MODE]");
    expect(block).toContain("The browse tool is available for looking at live web pages.");
    expect(block).toContain("do NOT perform any action");
    expect(block).toContain(START_PLANNING_TOOL);
    expect(block).toContain(START_BUILD_TOOL);
    // Both routes must say what they do, or the model cannot choose between them.
    expect(block).toContain("build mode");
    expect(block).toContain("planning mode");
    // The image exception is stated in the prompt too, or the model would be
    // told to plan something the tool list says it may do.
    expect(block).toContain("generate_image");
    // The automation exceptions are stated too, with the list-before-edit
    // and ask-when-ambiguous rules the tools rely on.
    expect(block).toContain("schedule_automation");
    expect(block).toContain("list_automations");
    expect(block).toContain("edit_automation");
    expect(block).toContain("delete_automation");
  });

  it("names the conversation's plan document in the build instruction", () => {
    const instruction = buildBuildModeInstruction(3);
    expect(instruction).toContain("[BUILD mode]");
    expect(instruction).toContain("PLAN_3.md");
  });

  it("sanitizes the chat id in the build instruction", () => {
    expect(buildBuildModeInstruction("a/b")).toContain("PLAN_a_b.md");
  });
});

describe("recordAgentMode", () => {
  it("appends an internal marker row", async () => {
    await recordAgentMode(1, "3", "plan");
    expect(appendChatMessageForUser).toHaveBeenCalledWith(1, {
      chatId: "3",
      role: "assistant",
      content: `${AGENT_MODE_MESSAGE_PREFIX}plan`,
    });
  });
});
