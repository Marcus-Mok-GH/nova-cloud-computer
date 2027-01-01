// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Workspace from "./Workspace";

const fixture = vi.hoisted(() => ({
  messages: [] as Array<{
    id: number;
    role: "user" | "assistant";
    content: string;
  }>,
  liveEvents: [] as Array<Record<string, unknown>>,
  working: true,
  recording: vi.fn(),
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
      frame: { useQuery: () => ({ data: { ready: false } }) },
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
const browse = {
  id: "browse-1",
  name: "browse",
  state: "completed",
  args: {},
  browserRecordingId: recordingId,
};
const toolMessage = (id: number, activity = browse) => ({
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
  "preserves the same %s recording panel and media from live row to ledger row, then refreshes on settling",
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
    render();
    expect(
      container.querySelector('[data-testid="browser-session-panel"]')
    ).toBe(panel);
    expect(fixture.refetchRecording).toHaveBeenCalledOnce();
  }
);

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
