// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolActivity } from "@/lib/chatMessages";
import { LiveActivityCard, ToolRunGroup } from "./toolActivityLine";

let container: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  container = undefined;
  root = undefined;
});

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
}

const read = (id: string, state: ToolActivity["state"]): ToolActivity => ({
  id,
  name: "read_file",
  state,
  args: { arguments: `{"file":"${id}.txt"}` },
});

function buttonWith(text: string): HTMLButtonElement | undefined {
  return Array.from(container!.querySelectorAll("button")).find(button =>
    (button.textContent ?? "").includes(text)
  );
}

describe("tool expanders default to open", () => {
  it("ToolRunGroup opens a settled run and still collapses on demand", async () => {
    vi.useFakeTimers();
    try {
      mount(
        <ToolRunGroup
          activities={[read("t-1", "completed"), read("t-2", "completed")]}
        />
      );
      const toggle = container!.querySelector("button")!;
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(
        container!.querySelector('[data-testid="tool-run-group-detail"]')
      ).not.toBeNull();

      await act(async () => {
        toggle.click();
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(
        container!.querySelector('[data-testid="tool-run-group-detail"]')
      ).not.toBeNull();
      act(() => vi.advanceTimersByTime(300));
      expect(
        container!.querySelector('[data-testid="tool-run-group-detail"]')
      ).toBeNull();
      expect(container!.textContent).toContain("Finished · 2 steps");

      await act(async () => {
        toggle.click();
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(
        container!.querySelector('[data-testid="tool-run-group-detail"]')
      ).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapsing keeps the panel mounted for the closing beat, then unmounts", () => {
    vi.useFakeTimers();
    try {
      mount(
        <ToolRunGroup
          activities={[read("t-1", "completed"), read("t-2", "completed")]}
        />
      );
      const toggle = container!.querySelector("button")!;
      const panel = () =>
        container!.querySelector('[data-testid="tool-run-group-detail"]');

      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(panel()).not.toBeNull();
      act(() => vi.advanceTimersByTime(259));
      expect(panel()).not.toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(panel()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-opening during the closing beat cancels the unmount", () => {
    vi.useFakeTimers();
    try {
      mount(
        <ToolRunGroup
          activities={[read("t-1", "completed"), read("t-2", "completed")]}
        />
      );
      const toggle = container!.querySelector("button")!;
      const panel = () =>
        container!.querySelector('[data-testid="tool-run-group-detail"]');

      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(panel()).not.toBeNull();
      act(() => vi.advanceTimersByTime(100));
      expect(panel()!.className).toContain("tool-panel-anim-closing");
      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(panel()).not.toBeNull();
      expect(panel()!.className).not.toContain("tool-panel-anim-closing");
      act(() => vi.advanceTimersByTime(300));
      expect(panel()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a long run's group by default and can still fold the step list", async () => {
    const activities = Array.from({ length: 30 }, (_, index) =>
      read(`t-${index + 1}`, index === 0 ? "failed" : "completed")
    );
    mount(<ToolRunGroup activities={activities} />);
    // The group itself opens without a tap, but the step list still folds:
    // the oldest step failed, so it is pinned above the five recent ones.
    expect(
      container!.querySelector('[data-testid="tool-run-group-detail"]')
    ).not.toBeNull();
    expect(container!.textContent).toContain("Didn’t work");
    expect(container!.textContent).toContain("Read File t-1.txt");
    expect(container!.textContent).not.toContain("Read File t-10.txt");

    const expand = buttonWith("earlier step");
    expect(expand).toBeDefined();
    await act(async () => {
      expand!.click();
    });
    expect(container!.textContent).toContain("Read File t-10.txt");
    expect(container!.textContent).toContain("Show fewer");
  });

  it("LiveActivityCard shows one step at a time, with history behind its toggle", async () => {
    const activities = [1, 2, 3, 4, 5].map(index =>
      read(`t-${index}`, index === 5 ? "running" : "completed")
    );
    mount(<LiveActivityCard activities={activities} working={true} />);
    // Only the running step is on stage; earlier steps are folded away.
    expect(container!.textContent).toContain("Read File t-5.txt");
    expect(container!.textContent).not.toContain("Read File t-1.txt");
    // The tally counts all five calls made, the one on stage included.
    expect(container!.textContent).toContain("5 files read");

    const toggle = container!.querySelector<HTMLButtonElement>(
      '[data-testid="tool-history-toggle"] button'
    )!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container!.textContent).toContain("Read File t-1.txt");
    expect(container!.textContent).toContain("Read File t-4.txt");
  });

  it("reads Worked for … when finished and shows the run tally when expanded", async () => {
    const activities = [1, 2, 3].map(index => read(`t-${index}`, "completed"));
    mount(
      <LiveActivityCard activities={activities} working={false} durationSec={125} />
    );
    expect(container!.textContent).toContain("Worked for 2 mins and 5 secs");
    // The final call stays on stage; the earlier two sit in history.
    expect(container!.textContent).toContain("Read File t-3.txt");
    expect(container!.textContent).not.toContain("Read File t-1.txt");

    const toggle = container!.querySelector<HTMLButtonElement>(
      '[data-testid="tool-history-toggle"] button'
    )!;
    await act(async () => {
      toggle.click();
    });
    // Expanded, the toggle shows the usual per-tool tally for the whole
    // run (all three calls) above the history rows.
    expect(container!.textContent).toContain("3 files read");
    expect(container!.textContent).toContain("Read File t-1.txt");
  });

  it("swipes the previous call up and away when the next one arrives", async () => {
    vi.useFakeTimers();
    try {
      mount(
        <LiveActivityCard
          activities={[read("t-1", "running")]}
          working={true}
        />
      );
      expect(container!.textContent).toContain("Read File t-1.txt");
      expect(
        container!.querySelector('[data-testid="single-tool-leaving"]')
      ).toBeNull();

      // The next call arrives: t-1 settles and swipes up out of the stage
      // while t-2 rises into its place.
      act(() => {
        root?.render(
          <LiveActivityCard
            activities={[read("t-1", "completed"), read("t-2", "running")]}
            working={true}
          />
        );
      });
      const leaving = container!.querySelector(
        '[data-testid="single-tool-leaving"]'
      );
      expect(leaving).not.toBeNull();
      expect(leaving!.textContent).toContain("Read File t-1.txt");
      expect(container!.textContent).toContain("Read File t-2.txt");

      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(
        container!.querySelector('[data-testid="single-tool-leaving"]')
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shell steps collapse once they finish", () => {
  const shell = (
    state: ToolActivity["state"],
    detail?: string
  ): ToolActivity => ({
    id: "sh-1",
    name: "run_bash",
    state,
    args: { arguments: '{"command":"npm test"}' },
    detail,
  });

  it("stays open while running and collapses when the result lands", () => {
    vi.useFakeTimers();
    try {
      mount(<ToolRunGroup activities={[shell("running", "building")]} />);
      const panel = () =>
        container!.querySelector('[data-testid="plain-tool-detail"]');
      expect(panel()).not.toBeNull();
      expect(container!.textContent).toContain("npm test");

      act(() => {
        root?.render(
          <ToolRunGroup activities={[shell("completed", "all tests passed")]} />
        );
      });
      // The enclosing run group is still open; only the shell step folded.
      const stepToggle = container!.querySelector(
        '[data-testid="plain-tool-activity"] button'
      );
      expect(stepToggle?.getAttribute("aria-expanded")).toBe("false");
      expect(panel()).not.toBeNull();
      act(() => vi.advanceTimersByTime(300));
      expect(panel()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts collapsed when a finished shell step is loaded", () => {
    mount(
      <ToolRunGroup activities={[shell("completed", "all tests passed")]} />
    );
    expect(
      container!.querySelector('[data-testid="plain-tool-detail"]')
    ).toBeNull();
  });
});
