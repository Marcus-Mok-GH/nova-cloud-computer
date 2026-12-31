import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserLivestream } from "@/components/BrowserLivestream";
import type { ToolActivity } from "./chatMessages";
import {
  BROWSE_TOOL_NAME,
  hasBrowseActivity,
  isBrowsingNow,
  LiveActivityCard,
} from "./toolActivityLine";

const useFrame = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({
  trpc: {
    browser: { frame: { useQuery: useFrame } },
    useUtils: () => ({ composio: { status: { invalidate: vi.fn() } } }),
    composio: {
      status: { useQuery: vi.fn() },
      connect: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

const activity = (
  name: string,
  state: ToolActivity["state"] = "running"
): ToolActivity => ({ id: `${name}-${state}`, name, state, args: {} });

beforeEach(() => {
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

describe("LiveActivityCard browser livestream", () => {
  it("renders the livestream below the tool rows when browsing while working", () => {
    const markup = renderToStaticMarkup(
      <LiveActivityCard activities={[activity("browse")]} working />
    );
    expect(markup).toContain('data-testid="browser-livestream"');
    expect(markup.indexOf('data-testid="browser-livestream"')).toBeGreaterThan(
      markup.indexOf('data-testid="single-tool-current"')
    );
    expect(useFrame).toHaveBeenCalledWith(undefined, {
      enabled: true,
      refetchInterval: 1000,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: false,
      retry: false,
    });
  });

  it("renders no livestream for non-browse activities", () => {
    const markup = renderToStaticMarkup(
      <LiveActivityCard activities={[activity("read_file")]} working />
    );
    expect(markup).not.toContain('data-testid="browser-livestream"');
    expect(useFrame).not.toHaveBeenCalled();
  });

  it("keeps polling a running browse call when the working flag lags", () => {
    const markup = renderToStaticMarkup(
      <LiveActivityCard activities={[activity("browse")]} working={false} />
    );
    expect(markup).toContain('data-testid="browser-livestream"');
    expect(useFrame.mock.calls[0][1].enabled).toBe(true);
  });

  it.each(["completed", "failed"] as const)(
    "freezes the panel after a %s browse call while work continues",
    state => {
      const markup = renderToStaticMarkup(
        <LiveActivityCard activities={[activity("browse", state)]} working />
      );
      expect(markup).toContain('data-testid="browser-livestream"');
      expect(useFrame).toHaveBeenCalledWith(undefined, {
        enabled: false,
        refetchInterval: false,
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: false,
        retry: false,
      });
      expect(markup).not.toContain("animate-pulse");
    }
  );

  it.each(["completed", "failed"] as const)(
    "hides the panel once work and the %s browse call have settled",
    state => {
      const markup = renderToStaticMarkup(
        <LiveActivityCard
          activities={[activity("browse", state)]}
          working={false}
        />
      );
      expect(markup).not.toContain('data-testid="browser-livestream"');
      expect(useFrame).not.toHaveBeenCalled();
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
