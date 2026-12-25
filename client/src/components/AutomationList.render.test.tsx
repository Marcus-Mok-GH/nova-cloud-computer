import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import AutomationList from "./AutomationList";
import type { UserAutomation } from "@/lib/userAutomations";

vi.mock("wouter", () => ({ useLocation: () => ["/app/automations", vi.fn()] }));

function automation(overrides: Partial<UserAutomation> = {}): UserAutomation {
  return {
    id: 7,
    name: "Weekly report",
    instructions: "Summarise the week and save a report.",
    frequency: "weekly",
    scheduleCron: "0 0 9 * * 1",
    scheduleTimezone: "UTC",
    enabled: true,
    scheduleActive: true,
    lastRunAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    lastError: null,
    definition: null,
    ...overrides,
  };
}

function renderList(
  overrides: Partial<React.ComponentProps<typeof AutomationList>> = {}
) {
  return renderToStaticMarkup(
    <AutomationList
      rows={[automation()]}
      isLoading={false}
      errorMessage={null}
      busyId={null}
      highlightId={null}
      onRetry={vi.fn()}
      onToggle={vi.fn()}
      onDelete={vi.fn()}
      onEdit={vi.fn()}
      onApplied={vi.fn()}
      onCompose={vi.fn()}
      onCreateManual={vi.fn()}
      {...overrides}
    />
  );
}

describe("AutomationList", () => {
  it("shows what an automation is, when it runs, and when it last ran", () => {
    const markup = renderList();
    expect(markup).toContain('data-testid="automation-7"');
    expect(markup).toContain("Weekly report");
    expect(markup).toContain("Scheduled");
    expect(markup).toContain("Weekly");
    expect(markup).toContain("UTC");
    expect(markup).toContain("3h ago");
    expect(markup).toContain("Pause");
  });

  it("offers both ways to change an automation on every row", () => {
    const markup = renderList();
    expect(markup).toContain("Edit");
    expect(markup).toContain("Describe a change");
  });

  it("shows the row's own timezone in its schedule line", () => {
    const markup = renderList({
      rows: [
        automation({
          scheduleTimezone: "Asia/Tokyo",
          definition: { scheduleSemantics: "wall-clock" },
        }),
      ],
    });
    expect(markup).toContain("Asia/Tokyo");
  });

  it("offers Resume for a paused automation instead of Pause", () => {
    const markup = renderList({
      rows: [
        automation({ enabled: false, scheduleActive: false, lastRunAt: null }),
      ],
    });
    expect(markup).toContain("Paused");
    expect(markup).toContain("Resume");
    expect(markup).toContain("Not run yet");
    expect(markup).not.toContain(">Pause<");
  });

  it("surfaces the last error on the row that produced it", () => {
    const markup = renderList({
      rows: [
        automation({ lastError: "Nova could not complete this automation." }),
      ],
    });
    expect(markup).toContain("Nova could not complete this automation.");
  });

  it("links back to the mission conversation when the runtime recorded one", () => {
    const markup = renderList({
      rows: [automation({ definition: { runtime: { chatId: "chat-42" } } })],
    });
    expect(markup).toContain("Open its conversation");
  });

  it("keeps the conversation action out of a row that has never run", () => {
    const markup = renderList();
    expect(markup).not.toContain("Open its conversation");
  });

  it("shows a loading skeleton instead of claiming there are none", () => {
    const markup = renderList({ rows: [], isLoading: true });
    expect(markup).toContain('data-testid="automations-loading"');
    expect(markup).not.toContain('data-testid="automations-empty"');
  });

  it("shows the error and a retry when the list cannot load", () => {
    const markup = renderList({
      rows: [],
      errorMessage: "Could not load your automations.",
    });
    expect(markup).toContain("Could not load your automations.");
    expect(markup).toContain("Try again");
  });

  it("explains what the page is for when nothing is scheduled yet", () => {
    const markup = renderList({ rows: [] });
    expect(markup).toContain('data-testid="automations-empty"');
    expect(markup).toContain("No automations yet");
    expect(markup).toContain("Create automation");
    expect(markup).toContain("Create manually");
  });
});
