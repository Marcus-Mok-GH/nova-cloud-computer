// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Workspace from "./Workspace";
import type { ToolActivity } from "@/lib/chatMessages";

const fixture = vi.hoisted(() => ({
  messages: [] as Array<{
    id: number;
    role: "user" | "assistant";
    content: string;
  }>,
  liveEvents: [] as Array<Record<string, unknown>>,
  working: true,
  recording: vi.fn(),
  frame: vi.fn(),
  refetchRecording: vi.fn(),
  scrolledUp: { current: false },
  emptyQuery: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

const mutation = {
  mutate: vi.fn(),
  mutateAsync: vi.fn(async () => ({})),
  isPending: false,
};

vi.mock("@/components/DashboardLayout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <main data-testid="workspace-shell">{children}</main>
  ),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    browser: {
      recording: { useQuery: fixture.recording },
      frame: { useQuery: fixture.frame },
    },
    workspace: { computer: { useQuery: fixture.emptyQuery } },
    chats: {
      create: { useMutation: () => mutation },
      models: {
        useQuery: () => ({
          data: { models: [], current: "nova-pro", plan: "free" },
        }),
      },
      setModel: { useMutation: () => mutation },
    },
    billing: {
      createCheckout: { useMutation: () => mutation },
      subscription: {
        useQuery: () => ({
          data: { plan: "free", proAccess: true, accessActive: true },
        }),
      },
    },
    auth: {
      onboarding: { useQuery: () => ({ data: undefined, isLoading: false }) },
    },
    automations: { list: { useQuery: () => ({ data: [] }) } },
    useUtils: () => ({
      workspace: {
        computer: { invalidate: vi.fn() },
        envVarRequests: { invalidate: vi.fn() },
      },
      chats: { messages: { invalidate: vi.fn() } },
      agentVm: { list: { invalidate: vi.fn() } },
      ai: { status: { invalidate: vi.fn() } },
    }),
  },
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/app", vi.fn()],
  useSearch: () => "",
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));
vi.mock("@/hooks/useWorkspaceChat", () => ({
  useWorkspaceChat: () => ({
    draft: "",
    setDraft: vi.fn(),
    composerAttachments: [],
    setComposerAttachments: vi.fn(),
    preparingAttachments: false,
    composerImageInputRef: { current: null },
    addChatAttachments: vi.fn(),
    canSendComposer: false,
    submit: vi.fn(),
    sendMessage: vi.fn(),
    handleRegenerate: vi.fn(),
    savedMessages: { data: fixture.messages, isLoading: false },
    queueNotice: null,
    priorityNotice: null,
    agentIsWorking: fixture.working,
    composerBusy: false,
    canStopRun: false,
    pendingUserContent: "",
    baselineMessageId: 0,
    liveEvents: fixture.liveEvents,
    stopLedgerCutoffId: 0,
    settledWhileAway: false,
    revertChat: vi.fn(),
    userScrolledUpRef: fixture.scrolledUp,
    pendingEnvVarRequests: [],
    fulfillEnvVarRequest: vi.fn(),
    dismissEnvVarRequest: vi.fn(),
    fulfillingEnvVarRequest: false,
  }),
}));

vi.mock("@/components/WorkingAnimation", () => ({
  WorkingAnimation: () => <span />,
}));

vi.mock("@/hooks/useThreadScroll", () => ({
  useThreadScroll: () => ({
    userScrolledUpRef: { current: false },
    debugEntries: [],
  }),
}));
const recordingId = "12345678-1234-4234-8234-123456789abc";
const browse: ToolActivity = {
  id: "browse-1",
  name: "browse",
  state: "completed",
  args: {},
  browserRecordingId: recordingId,
};
const toolMessage = (id: number, activity: ToolActivity = browse) => ({
  id,
  role: "assistant" as const,
  content: "__nova_tool_activity__:" + JSON.stringify(activity),
});
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/app?chatId=1");
  fixture.recording.mockReset();
  fixture.refetchRecording.mockReset();
  fixture.frame.mockReset();
  fixture.frame.mockReturnValue({ data: { ready: false } });
  fixture.recording.mockReturnValue({
    data: { status: "pending" },
    refetch: fixture.refetchRecording,
  });
  fixture.working = true;
  fixture.messages = [{ id: 1, role: "user", content: "Browse" }];
  fixture.liveEvents = [{ kind: "tool", activity: browse }];
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const render = () => act(() => root.render(<Workspace />));

it.each(["pending", "ready"])(
  "preserves the same pinned %s media from live row to ledger row and leaves playback in history on settling",
  status => {
    fixture.recording.mockReturnValue({
      data: { status },
      refetch: fixture.refetchRecording,
    });
    const earlier = { ...browse, id: "earlier", name: "read_file" };
    fixture.liveEvents.unshift({ kind: "tool", activity: earlier });
    render();
    const panel = container.querySelector(
      '[data-testid="browser-session-panel"]'
    );
    const mediaSelector =
      status === "ready" ? "video" : '[data-testid="browser-livestream"]';
    const media = container.querySelector(mediaSelector);
    expect(media).not.toBeNull();
    expect(panel).not.toBeNull();
    fixture.messages = [
      ...fixture.messages,
      toolMessage(2, earlier),
      toolMessage(3),
    ];
    render();
    expect(
      container.querySelector('[data-testid="tool-run-group"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="browser-session-panel"]')
    ).toBe(panel);
    expect(container.querySelector(mediaSelector)).toBe(media);
    expect(fixture.refetchRecording).not.toHaveBeenCalled();
    fixture.working = false;
    fixture.liveEvents = [];
    fixture.recording.mockReturnValue({
      data: { status: "ready" },
      refetch: fixture.refetchRecording,
    });
    render();
    expect(
      container.querySelector('[data-testid="pinned-browser-session"]')
    ).toBeNull();
    const viewport = container.querySelector(
      '[data-testid="chat-transcript-viewport"]'
    )!;
    expect(viewport.querySelector("video")?.getAttribute("src")).toBe(
      "/api/browser/recording/" + recordingId
    );
    expect(container.querySelectorAll("video")).toHaveLength(1);
  }
);

it.each(["pending", "ready", "without recording ID"])(
  "keeps the %s browser pinned when later non-browser tools become current across tool groups",
  status => {
    fixture.recording.mockReturnValue({
      data: { status },
      refetch: fixture.refetchRecording,
    });
    const browser = {
      ...browse,
      browserRecordingId:
        status === "without recording ID" ? undefined : recordingId,
    };
    fixture.liveEvents = [{ kind: "tool", activity: browser }];
    render();
    const pinned = container.querySelector(
      '[data-testid="pinned-browser-session"]'
    )!;
    const viewport = container.querySelector(
      '[data-testid="chat-transcript-viewport"]'
    )!;
    const mediaSelector =
      status === "ready" ? "video" : '[data-testid="browser-livestream"]';
    const media = pinned?.querySelector(mediaSelector);
    expect(pinned).not.toBeNull();
    expect(media).not.toBeNull();
    // A sibling of the scrolling transcript cannot scroll away with its rows.
    expect(pinned.parentElement).toBe(viewport.parentElement);
    expect(viewport.contains(pinned)).toBe(false);

    const read = {
      id: "read-1",
      name: "read_file",
      state: "running",
      args: {},
    };
    fixture.liveEvents.push({ kind: "tool", activity: read });
    render();
    expect(
      container.querySelector('[data-testid="single-tool-current"]')
        ?.textContent
    ).toContain("Read File");
    expect(pinned.querySelector(mediaSelector)).toBe(media);

    // Persist the first group and split it from a new live group with text.
    fixture.messages.push(
      toolMessage(2, browser),
      toolMessage(3, { ...read, state: "completed" }),
      { id: 4, role: "assistant", content: "Continuing with the next step." }
    );
    fixture.liveEvents = [
      {
        kind: "tool",
        activity: {
          id: "bash-1",
          name: "run_bash",
          state: "running",
          args: {},
        },
      },
    ];
    render();
    expect(
      container.querySelector('[data-testid="single-tool-current"]')
        ?.textContent
    ).toContain("Run Command");
    expect(
      container.querySelector('[data-testid="pinned-browser-session"]')
    ).toBe(pinned);
    expect(pinned.querySelector(mediaSelector)).toBe(media);
    expect(container.querySelectorAll(mediaSelector)).toHaveLength(1);
    expect(
      viewport.querySelector('[data-testid="browser-session-panel"]')
    ).toBeNull();
    if (status !== "ready") {
      expect(fixture.frame.mock.calls.at(-1)?.[1].enabled).toBe(true);
    }
  }
);

it("does not pin the previous turn's browser during a new turn", () => {
  fixture.messages.push(toolMessage(2), {
    id: 3,
    role: "user",
    content: "Now read a file",
  });
  fixture.liveEvents = [
    {
      kind: "tool",
      activity: { id: "read-1", name: "read_file", state: "running", args: {} },
    },
  ];
  render();
  expect(
    container.querySelector('[data-testid="pinned-browser-session"]')
  ).toBeNull();
  expect(
    container.querySelector('[data-testid="browser-session-panel"]')
  ).not.toBeNull();
});

it("passes active-turn polling only to the current run, even if old history still says running", () => {
  fixture.recording.mockReturnValue({
    data: { status: "unavailable" },
    refetch: fixture.refetchRecording,
  });
  fixture.liveEvents = [];
  const oldId = "22345678-1234-4234-8234-123456789abc";
  fixture.messages = [
    { id: 1, role: "user", content: "Old run" },
    toolMessage(2, {
      ...browse,
      id: "old-browse",
      state: "running",
      browserRecordingId: oldId,
    }),
    { id: 3, role: "user", content: "Current run" },
    toolMessage(4),
  ];
  render();
  const interval = (id: string) =>
    fixture.recording.mock.calls.filter(call => call[0].id === id).at(-1)![1]
      .refetchInterval;
  const unavailable = { state: { data: { status: "unavailable" } } };
  expect(interval(oldId)(unavailable)).toBe(false);
  expect(interval(recordingId)(unavailable)).toBe(1000);
});

it("retains the pinned live frame while the recording ID arrives and pending frames are unavailable", () => {
  const frame = "data:image/png;base64,cGlubmVk";
  fixture.frame.mockReturnValue({ data: { ready: true, frame } });
  fixture.liveEvents = [
    { kind: "tool", activity: { ...browse, browserRecordingId: undefined } },
  ];
  render();
  expect(
    container
      .querySelector('[data-testid="browser-livestream-frame"]')
      ?.getAttribute("src")
  ).toBe(frame);
  fixture.frame.mockReturnValue({ data: { ready: false } });
  fixture.liveEvents = [{ kind: "tool", activity: browse }];
  render();
  expect(
    container.querySelector('[data-testid="browser-session-panel"]')
  ).not.toBeNull();
  expect(
    container
      .querySelector('[data-testid="browser-livestream-frame"]')
      ?.getAttribute("src")
  ).toBe(frame);
  expect(container.querySelector("video")).toBeNull();
  fixture.frame.mockReturnValue({ isError: true });
  render();
  expect(
    container
      .querySelector('[data-testid="browser-livestream-frame"]')
      ?.getAttribute("src")
  ).toBe(frame);
  fixture.recording.mockReturnValue({
    data: { status: "ready" },
    refetch: fixture.refetchRecording,
  });
  render();
  expect(container.querySelector("video")?.getAttribute("src")).toBe(
    "/api/browser/recording/" + recordingId
  );
  expect(
    container.querySelector('[data-testid="browser-livestream"]')
  ).toBeNull();
});

it("does not reuse a pinned frame for another browse activity", () => {
  fixture.frame.mockReturnValue({
    data: { ready: true, frame: "data:image/png;base64,b2xk" },
  });
  fixture.liveEvents = [
    { kind: "tool", activity: { ...browse, browserRecordingId: undefined } },
  ];
  render();
  fixture.frame.mockReturnValue({ data: { ready: false } });
  fixture.liveEvents = [
    { kind: "tool", activity: { ...browse, id: "another-browse" } },
  ];
  render();
  expect(
    container.querySelector('[data-testid="browser-livestream-frame"]')
  ).toBeNull();
});
