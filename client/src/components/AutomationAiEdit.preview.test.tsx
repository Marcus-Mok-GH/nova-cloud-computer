// @vitest-environment jsdom
/**
 * Interactive coverage for the AI-edit preview: what Apply will save must
 * be exactly what the preview shows. The static render test covers the
 * panel's initial state; these pin the planned state - an args-only
 * revision, a plan made from a row version that has since moved, and a
 * long-text change buried past the snippet cut.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AutomationAiEdit from "./AutomationAiEdit";
import type { UserAutomation } from "@/lib/userAutomations";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const mocks = vi.hoisted(() => ({
  planUserAutomationEdit: vi.fn(),
  updateUserAutomation: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock("@/lib/userAutomations", () => {
  class AutomationRequestError extends Error {
    status?: number;
  }
  return {
    AutomationRequestError,
    planUserAutomationEdit: mocks.planUserAutomationEdit,
    updateUserAutomation: mocks.updateUserAutomation,
  };
});

const UPDATED_AT = "2026-12-25T00:00:00.000Z";

function automation(overrides: Partial<UserAutomation> = {}): UserAutomation {
  return {
    id: 7,
    name: "Weekly report",
    instructions: "Summarise the week and save a report.",
    frequency: "weekly",
    scheduleCron: "0 0 17 * * 5",
    scheduleTimezone: "Asia/Tokyo",
    executionPrompt: "Summarise the week.",
    args: { tone: "short" },
    enabled: true,
    scheduleActive: true,
    lastRunAt: null,
    lastError: null,
    definition: { scheduleSemantics: "wall-clock" },
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

function planResult(overrides: Record<string, unknown> = {}) {
  return {
    edited: true,
    created: false,
    blocked: false,
    currentUpdatedAt: UPDATED_AT,
    plan: {
      name: "Weekly report",
      instructions: "Summarise the week and save a report.",
      frequency: "weekly",
      scheduleCron: "0 0 17 * * 5",
      scheduleTimezone: "Asia/Tokyo",
      scheduleHuman: "Weekly · 17:00 · Fri",
      executionPrompt: "Summarise the week.",
      args: { tone: "short" },
      definition: { scheduleSemantics: "wall-clock" },
      ...overrides,
    },
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderPanel(row: UserAutomation) {
  act(() => {
    root.render(
      <AutomationAiEdit automation={row} onApplied={vi.fn()} onClose={vi.fn()} />
    );
  });
}

async function describeChange(row: UserAutomation) {
  renderPanel(row);
  const textarea = container.querySelector("textarea");
  expect(textarea).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(textarea, "make the change please");
    textarea?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = Array.from(container.querySelectorAll("button")).find(button =>
    button.textContent?.includes("Preview change")
  );
  expect(submit).not.toBeUndefined();
  await act(async () => {
    submit?.click();
  });
}

function findButton(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find(button =>
    button.textContent?.includes(text)
  );
}

describe("AutomationAiEdit preview", () => {
  it("shows the run parameters when only the args change", async () => {
    mocks.planUserAutomationEdit.mockResolvedValue(
      planResult({ args: { tone: "detailed" } })
    );
    await describeChange(automation());
    const text = container.textContent ?? "";
    expect(text).toContain("Run parameters");
    expect(text).toContain("detailed");
    expect(text).toContain("short");
  });

  it("shows plan definition changes the runner will follow", async () => {
    // Constraints/recipients live in `definition`; Apply saves them, so
    // the preview must show them. Server-owned keys (runtime, the
    // schedule stamp) are not the planner's to change and stay hidden.
    mocks.planUserAutomationEdit.mockResolvedValue(
      planResult({
        definition: {
          scheduleSemantics: "wall-clock",
          runtime: { chatId: "someone-elses" },
          constraints: { recipient: "team@example.com" },
        },
      })
    );
    await describeChange(automation());
    const text = container.textContent ?? "";
    expect(text).toContain("Run plan details");
    expect(text).toContain("team@example.com");
    expect(text).not.toContain("someone-elses");
  });

  it("blocks Apply and warns when the row moved since the plan was made", async () => {
    // The server planned from a newer row version than the displayed one.
    const stale = planResult({ args: { tone: "detailed" } });
    (stale as { currentUpdatedAt: string }).currentUpdatedAt =
      "2026-12-26T00:00:00.000Z";
    mocks.planUserAutomationEdit.mockResolvedValue(stale);
    await describeChange(automation());
    const text = container.textContent ?? "";
    expect(text).toContain(
      "changed since you described the edit"
    );
    expect(findButton("Apply change")?.disabled).toBe(true);
  });

  it("reveals the full text of a long change before Apply", async () => {
    const longTail = "end with a one-line summary of open questions.";
    mocks.planUserAutomationEdit.mockResolvedValue(
      planResult({
        instructions: `Summarise the week and save a report. ${"Keep sentences short. ".repeat(30)}${longTail}`,
      })
    );
    await describeChange(automation());
    let text = container.textContent ?? "";
    expect(text).toContain("Show full text");
    expect(text).not.toContain(longTail);
    await act(async () => {
      findButton("Show full text")?.click();
    });
    text = container.textContent ?? "";
    expect(text).toContain(longTail);
  });
});
