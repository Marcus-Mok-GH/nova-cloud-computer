import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import AutomationAiEdit from "./AutomationAiEdit";
import type { UserAutomation } from "@/lib/userAutomations";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

const row: UserAutomation = {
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
};

describe("AutomationAiEdit", () => {
  it("invites a one-sentence change before any plan exists", () => {
    const markup = renderToStaticMarkup(
      <AutomationAiEdit
        automation={row}
        onApplied={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(markup).toContain('data-testid="automation-ai-edit-7"');
    expect(markup).toContain("Change it with a sentence");
    expect(markup).toContain("Nothing is saved until you apply it");
    expect(markup).toContain("Weekday evenings");
    expect(markup).toContain("Preview change");
    // Nothing to apply yet: no preview box and no apply button.
    expect(markup).not.toContain("automation-ai-edit-preview");
    expect(markup).not.toContain("Apply change");
  });
});
