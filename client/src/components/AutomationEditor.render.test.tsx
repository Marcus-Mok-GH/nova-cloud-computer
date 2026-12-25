import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { AutomationEditorForm } from "./AutomationEditor";
import type { UserAutomation } from "@/lib/userAutomations";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

function automation(overrides: Partial<UserAutomation> = {}): UserAutomation {
  return {
    id: 7,
    name: "Weekly report",
    instructions: "Summarise the week and save a report.",
    frequency: "weekly",
    scheduleCron: "0 0 17 * * 5",
    scheduleTimezone: "Asia/Tokyo",
    executionPrompt: "Summarise the week.",
    enabled: true,
    scheduleActive: true,
    lastRunAt: null,
    lastError: null,
    definition: { scheduleSemantics: "wall-clock" },
    updatedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  };
}

function renderForm(row: UserAutomation | null) {
  return renderToStaticMarkup(
    <AutomationEditorForm
      automation={row}
      onSaved={vi.fn()}
      onCancel={vi.fn()}
    />
  );
}

describe("AutomationEditorForm", () => {
  it("opens an existing weekly automation on its stored time, day, and timezone", () => {
    const markup = renderForm(automation());
    expect(markup).toContain("Weekly report");
    expect(markup).toContain('type="time"');
    expect(markup).toContain('value="17:00"');
    // Friday is one of the day chips for a weekly schedule.
    expect(markup).toContain("Fri");
    expect(markup).toContain("<select");
    expect(markup).toContain("Asia/Tokyo");
    expect(markup).toContain("Runs Weekly · 17:00 · Fri · Asia/Tokyo");
    expect(markup).toContain("Save changes");
  });

  it("converts a legacy UTC schedule to local time and says so", () => {
    const markup = renderForm(
      automation({
        scheduleCron: "0 0 0 * * *",
        frequency: "daily",
        definition: {},
      })
    );
    expect(markup).toContain('data-testid="automation-editor-legacy-note"');
    expect(markup).toContain('value="09:00"');
    expect(markup).not.toContain('value="00:00"');
  });

  it("opens in direct-cron mode for a schedule the presets cannot represent", () => {
    const markup = renderForm(
      automation({ scheduleCron: "0 0 9 1 * *", frequency: "custom" })
    );
    expect(markup).toContain('data-testid="automation-editor-advanced-note"');
    expect(markup).toContain('value="0 0 9 1 * *"');
  });

  it("shows a legacy unconvertible cron in UTC, never paired with a local zone", () => {
    // The stored expression runs 09:00 UTC. Pairing its preview with the
    // row's Asia/Tokyo label claimed an 09:00 Tokyo fire (00:00Z) that
    // would never happen.
    const markup = renderForm(
      automation({
        scheduleCron: "0 0 9 1 * *",
        frequency: "custom",
        scheduleTimezone: "Asia/Tokyo",
        definition: {},
      })
    );
    expect(markup).toContain('data-testid="automation-editor-legacy-raw-note"');
    expect(markup).not.toContain('data-testid="automation-editor-legacy-note"');
    expect(markup).toContain("Runs 0 0 9 1 * * · UTC");
    expect(markup).not.toContain("Runs 0 0 9 1 * * · Asia/Tokyo");
  });

  it("defaults a new automation to daily at 09:00 in the local timezone", () => {
    const markup = renderForm(null);
    expect(markup).toContain('value="09:00"');
    expect(markup).toContain("Create automation");
    expect(markup).toContain("Daily");
  });
});
