// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserLivestream } from "@/components/BrowserLivestream";
import {
  groupPersistedChatItems,
  TOOL_ACTIVITY_MESSAGE_PREFIX,
  type ToolActivity,
} from "./chatMessages";
import {
  BROWSE_TOOL_NAME,
  hasBrowseActivity,
  isBrowsingNow,
  LiveActivityCard,
  ToolRunGroup,
} from "./toolActivityLine";

const { useFrame, useRecording } = vi.hoisted(() => ({
  useFrame: vi.fn(),
  useRecording: vi.fn(),
}));
vi.mock("@/lib/neonAuth", () => ({ getNeonAccessToken: async () => null }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    browser: {
      frame: { useQuery: useFrame },
      recording: { useQuery: useRecording },
    },
    useUtils: () => ({ composio: { status: { invalidate: vi.fn() } } }),
    composio: {
      status: { useQuery: vi.fn() },
      connect: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

vi.mock("@/components/WorkingAnimation", () => ({
  WorkingAnimation: () => <span data-testid="working-animation" />,
}));

const activity = (
  name: string,
  state: ToolActivity["state"] = "running"
): ToolActivity => ({ id: `${name}-${state}`, name, state, args: {} });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useRecording.mockReset();
  useRecording.mockReturnValue({
    data: { status: "pending" },
    refetch: vi.fn(),
  });
  useFrame.mockReset();
  useFrame.mockReturnValue({ data: { ready: false } });
});

describe("browser activity helpers", () => {
  it("uses the browse tool name", () => {
    expect(BROWSE_TOOL_NAME).toBe("browse");
  });

  it.each([
    { activities: [], hasBrowse: false, browsing: false },
    { activities: [activity("browse")], hasBrowse: true, browsing: true },
    {
      activities: [activity("browse", "completed")],
      hasBrowse: true,
      browsing: false,
    },
    {
      activities: [activity("browse", "failed")],
      hasBrowse: true,
      browsing: false,
    },
    { activities: [activity("read_file")], hasBrowse: false, browsing: false },
    {
      activities: [activity("read_file", "completed")],
      hasBrowse: false,
      browsing: false,
    },
    {
      activities: [activity("read_file", "failed")],
      hasBrowse: false,
      browsing: false,
    },
    {
      activities: [activity("browse", "completed"), activity("read_file")],
      hasBrowse: true,
      browsing: false,
    },
    {
      activities: [activity("browse"), activity("browse", "failed")],
      hasBrowse: true,
      browsing: true,
    },
  ])(
    "detects browse state in $activities",
    ({ activities, hasBrowse, browsing }) => {
      expect(hasBrowseActivity(activities)).toBe(hasBrowse);
      expect(isBrowsingNow(activities)).toBe(browsing);
    }
  );
});

describe("BrowserLivestream", () => {
  it("renders the ready frame with its exact data URI", () => {
    const frame = "data:image/png;base64,aGVsbG8=";
    useFrame.mockReturnValue({ data: { ready: true, frame } });
    const markup = renderToStaticMarkup(<BrowserLivestream active />);
    expect(markup).toMatch(
      new RegExp(
        `<img[^>]*data-testid="browser-livestream-frame"[^>]*src="${frame}"`
      )
    );
    expect(markup).not.toContain(
      'data-testid="browser-livestream-placeholder"'
    );
  });

  it("renders the connecting placeholder before a frame is ready", () => {
    const markup = renderToStaticMarkup(<BrowserLivestream active />);
    expect(markup).toContain('data-testid="browser-livestream-placeholder"');
    expect(markup).toContain("Connecting to the desktop browser…");
    expect(markup).not.toContain('data-testid="browser-livestream-frame"');
  });
});

const recordingId = "12345678-1234-4234-8234-123456789abc";
const recordedBrowse = (
  state: ToolActivity["state"] = "running"
): ToolActivity => ({
  ...activity("browse", state),
  browserRecordingId: recordingId,
});
const videoUri = "/api/browser/recording/" + recordingId;
let container: HTMLDivElement | undefined;
let root: Root | undefined;

function render(node: React.ReactNode) {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => root!.render(node));
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = undefined;
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("browser session panel", () => {
  it("anchors earlier tools and browse above the panel and future live tools below it", () => {
    const markup = renderToStaticMarkup(
      <LiveActivityCard
        activities={[
          activity("thinking", "completed"),
          recordedBrowse("completed"),
          activity("read_file"),
        ]}
        working
      />
    );
    const panelIndex = markup.indexOf('data-testid="browser-session-panel"');
    expect(panelIndex).toBeGreaterThan(
      markup.indexOf('data-testid="tool-history-toggle"')
    );
    expect(panelIndex).toBeLessThan(
      markup.lastIndexOf('data-testid="single-tool-stage"')
    );
    expect(markup).toContain('data-testid="browser-livestream"');
    expect(useRecording.mock.calls[0][0]).toEqual({ id: recordingId });
  });

  it("keeps the same panel mounted when persisted browse activity is followed by non-browse work", () => {
    render(<LiveActivityCard activities={[recordedBrowse()]} working />);
    const panel = container!.querySelector(
      '[data-testid="browser-session-panel"]'
    );
    const frame = container!.querySelector(
      '[data-testid="browser-livestream"]'
    );
    render(
      <LiveActivityCard
        activities={[recordedBrowse("completed"), activity("read_file")]}
        working
      />
    );
    expect(
      container!.querySelector('[data-testid="browser-session-panel"]')
    ).toBe(panel);
    expect(container!.querySelector('[data-testid="browser-livestream"]')).toBe(
      frame
    );
    expect(
      container!.querySelector('[data-testid="single-tool-current"]')
        ?.textContent
    ).toContain("Read File");
    expect(useFrame.mock.calls.at(-1)?.[1].enabled).toBe(true);
  });

  it("keeps read_file and run_bash below the panel after browse", () => {
    render(
      <LiveActivityCard
        activities={[recordedBrowse("completed"), activity("read_file")]}
        working
      />
    );
    const panel = container!.querySelector(
      '[data-testid="browser-session-panel"]'
    )!;
    render(
      <LiveActivityCard
        activities={[
          recordedBrowse("completed"),
          activity("read_file", "completed"),
          activity("run_bash"),
        ]}
        working
      />
    );
    act(() =>
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="tool-history-toggle"] button'
        )!
        .click()
    );
    const history = container!.querySelector(
      '[data-testid="tool-history-list"]'
    )!;
    const stage = container!.querySelector(
      '[data-testid="single-tool-stage"]'
    )!;
    expect(history.textContent).toContain("Read File");
    expect(stage.textContent).toContain("Run Command");
    expect(
      panel.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      history.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      container!.querySelector('[data-testid="browser-session-panel"]')
    ).toBe(panel);
  });

  it("switches from live frames to the ready playable recording and stops polling", () => {
    render(<LiveActivityCard activities={[recordedBrowse()]} working />);
    expect(container!.querySelector("video")).toBeNull();
    const interval = useRecording.mock.calls.at(-1)![1].refetchInterval;
    expect(interval({ state: { data: { status: "pending" } } })).toBe(1000);
    expect(interval({ state: { data: { status: "ready" } } })).toBe(false);
    useRecording.mockReturnValue({
      data: { status: "ready" },
      refetch: vi.fn(),
    });
    render(
      <LiveActivityCard
        activities={[recordedBrowse("completed")]}
        working={false}
      />
    );
    const video = container!.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(videoUri);
    expect(video.controls).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(video.getAttribute("aria-label")).toBe("Browser session recording");
    expect(container!.textContent).toContain("Recorded browser session");
    expect(
      container!.querySelector('[data-testid="browser-livestream"]')
    ).toBeNull();
  });

  it("refreshes recording status when the mounted live row settles", () => {
    const refetch = vi.fn();
    useRecording.mockReturnValue({ data: { status: "unavailable" }, refetch });
    render(
      <LiveActivityCard activities={[recordedBrowse("completed")]} working />
    );
    render(
      <LiveActivityCard
        activities={[recordedBrowse("completed")]}
        working={false}
      />
    );
    expect(refetch).toHaveBeenCalledOnce();
    expect(
      useRecording.mock.calls
        .at(-1)![1]
        .refetchInterval({ state: { data: { status: "unavailable" } } })
    ).toBe(false);
    expect(container!.textContent).toContain("Browser recording unavailable");
    expect(container!.textContent).not.toContain("Live");
  });

  it("renders the recorded player in reloaded history outside collapsed details", () => {
    vi.useFakeTimers();
    useRecording.mockReturnValue({
      data: { status: "ready" },
      refetch: vi.fn(),
    });
    const rows = groupPersistedChatItems(
      [recordedBrowse("completed"), activity("read_file", "completed")].map(
        (tool, index) => ({
          id: index + 1,
          role: "assistant" as const,
          content: TOOL_ACTIVITY_MESSAGE_PREFIX + JSON.stringify(tool),
        })
      )
    );
    const group = rows[0];
    if (group.kind !== "toolRun")
      throw new Error("Expected persisted tool group");
    render(<ToolRunGroup activities={group.activities} />);
    expect(container!.querySelector("video")?.getAttribute("src")).toBe(
      videoUri
    );
    expect(
      container!.querySelector('[data-testid="tool-run-group-detail"] video')
    ).toBeNull();
    act(() => container!.querySelector("button")!.click());
    act(() => vi.advanceTimersByTime(300));
    expect(
      container!.querySelector('[data-testid="tool-run-group-detail"]')
    ).toBeNull();
    expect(container!.querySelector("video")?.getAttribute("src")).toBe(
      videoUri
    );
    expect(container!.textContent).not.toContain("Live");
    expect(useFrame).not.toHaveBeenCalled();
  });

  it("keeps only the original recording group visible across later browse groups", () => {
    useRecording.mockReturnValue({
      data: { status: "ready" },
      refetch: vi.fn(),
    });
    const markup = renderToStaticMarkup(
      <>
        <ToolRunGroup
          activities={[
            recordedBrowse("completed"),
            activity("browse", "completed"),
          ]}
        />
        <LiveActivityCard activities={[activity("browse")]} working />
        <ToolRunGroup activities={[activity("browse", "completed")]} />
      </>
    );
    expect(markup.match(/data-testid="browser-session-panel"/g)).toHaveLength(
      1
    );
    expect(markup.match(/<video/g)).toHaveLength(1);
  });

  it.each([true, false])(
    "explains query failures while preserving other tools (active=%s)",
    working => {
      useRecording.mockReturnValue({ isError: true, refetch: vi.fn() });
      const markup = renderToStaticMarkup(
        <LiveActivityCard
          activities={[
            recordedBrowse("completed"),
            activity("read_file", working ? "running" : "completed"),
          ]}
          working={working}
        />
      );
      expect(markup).toContain("The browser recording could not be loaded.");
      expect(markup).toContain('data-testid="single-tool-current"');
      expect(markup).toContain("Read File");
      if (!working) expect(markup).not.toContain("Live");
    }
  );

  it("explains video playback failures without hiding later tools", async () => {
    useRecording.mockReturnValue({
      data: { status: "ready" },
      refetch: vi.fn(),
    });
    render(
      <LiveActivityCard
        activities={[
          recordedBrowse("completed"),
          activity("read_file", "completed"),
        ]}
        working={false}
      />
    );
    await act(async () =>
      container!.querySelector("video")!.dispatchEvent(new Event("error"))
    );
    expect(container!.querySelector("video")).toBeNull();
    expect(container!.textContent).toContain(
      "The browser recording could not be loaded."
    );
    expect(
      container!.querySelector('[data-testid="single-tool-current"]')
    ).not.toBeNull();
  });

  it("keeps polling an active tool when the working flag lags", () => {
    render(
      <LiveActivityCard activities={[recordedBrowse()]} working={false} />
    );
    expect(useFrame.mock.calls.at(-1)![1].enabled).toBe(true);
  });

  it("polls pending historical recording status without accessing workspace-live frames", () => {
    useFrame.mockReturnValue({
      data: { ready: true, frame: "data:image/png;base64,b3RoZXItdHVybg==" },
    });
    render(<ToolRunGroup activities={[recordedBrowse("completed")]} />);
    expect(useFrame).not.toHaveBeenCalled();
    expect(
      container!.querySelector('[data-testid="browser-livestream"]')
    ).toBeNull();
    const interval = useRecording.mock.calls.at(-1)![1].refetchInterval;
    expect(interval({ state: { data: { status: "pending" } } })).toBe(1000);
    expect(interval({ state: { data: { status: "unavailable" } } })).toBe(
      false
    );
    expect(container!.textContent).toContain("Browser session in progress");
    useRecording.mockReturnValue({
      data: { status: "ready" },
      refetch: vi.fn(),
    });
    render(<ToolRunGroup activities={[recordedBrowse("completed")]} />);
    expect(container!.querySelector("video")?.getAttribute("src")).toBe(
      videoUri
    );
    expect(
      container!.querySelector('[data-testid="browser-livestream"]')
    ).toBeNull();
  });

  it("does not poll or show live frames for old unavailable recordings", () => {
    useRecording.mockReturnValue({
      data: { status: "unavailable" },
      refetch: vi.fn(),
    });
    render(<ToolRunGroup activities={[recordedBrowse("completed")]} />);
    expect(useFrame).not.toHaveBeenCalled();
    expect(
      useRecording.mock.calls
        .at(-1)![1]
        .refetchInterval({ state: { data: { status: "unavailable" } } })
    ).toBe(false);
    expect(container!.textContent).toContain("Browser recording unavailable");
  });

  it.each(["running", "completed"] as const)(
    "preserves live-browser fallback without a recording ID (%s)",
    state => {
      render(
        <LiveActivityCard activities={[activity("browse", state)]} working />
      );
      expect(
        container!.querySelector('[data-testid="browser-livestream"]')
      ).not.toBeNull();
      expect(useFrame.mock.calls.at(-1)![1].enabled).toBe(state === "running");
      expect(useRecording).not.toHaveBeenCalled();
    }
  );

  it.each(["completed", "failed"] as const)(
    "retains the last live frame and stops polling when browse %s and the card settles",
    state => {
      const frame = "data:image/png;base64,c2V0dGxlZA==";
      useFrame.mockReturnValue({ data: { ready: true, frame } });
      render(<LiveActivityCard activities={[activity("browse")]} working />);
      const stream = container!.querySelector(
        '[data-testid="browser-livestream"]'
      );
      expect(useFrame.mock.calls.at(-1)![1].enabled).toBe(true);
      useFrame.mockReturnValue({ data: { ready: false } });
      render(
        <LiveActivityCard
          activities={[activity("browse", state)]}
          working={false}
        />
      );
      expect(
        container!.querySelector('[data-testid="browser-livestream"]')
      ).toBe(stream);
      expect(container!.querySelector("img")?.getAttribute("src")).toBe(frame);
      expect(useFrame.mock.calls.at(-1)![1]).toMatchObject({
        enabled: false,
        refetchInterval: false,
      });
      expect(stream?.textContent).toBe("Live browser");
    }
  );

  it("renders no panel or recording query without a recording ID", () => {
    render(<LiveActivityCard activities={[activity("read_file")]} working />);
    expect(
      container!.querySelector('[data-testid="browser-session-panel"]')
    ).toBeNull();
    expect(useRecording).not.toHaveBeenCalled();
    expect(useFrame).not.toHaveBeenCalled();
  });
});
