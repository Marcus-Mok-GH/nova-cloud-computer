import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { GettingStartedChecklist } from "./GettingStartedChecklist";

/**
 * The checklist derives completion from real workspace events, so each test
 * shapes the four queries it reads: workspace.computer (chats/files),
 * automations.list, composio.status, and telegram.status.
 */
const data = vi.hoisted(() => ({
  computer: {
    chats: [] as unknown[],
    files: [] as unknown[],
    hasUserMessage: false,
  },
  automations: [] as unknown[],
  composio: { toolkits: {} as Record<string, { connected: boolean }> },
  telegram: { configured: false, chatId: null as string | null },
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    workspace: {
      computer: { useQuery: () => ({ data: data.computer }) },
    },
    automations: {
      list: { useQuery: () => ({ data: data.automations }) },
    },
    composio: {
      status: { useQuery: () => ({ data: data.composio }) },
    },
    telegram: {
      status: { useQuery: () => ({ data: data.telegram }) },
    },
  },
}));

vi.mock("@/contexts/LanguageContext", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string | number>) => {
      const strings: Record<string, string> = {
        "onboarding.checklistTitle": "Getting started with Nova",
        "onboarding.checklistProgress": "{{done}} of {{total}} done",
        "onboarding.checklistDismiss": "Dismiss getting started",
        "onboarding.checklistAccount": "Account created",
        "onboarding.checklistFirstMessage": "Send your first message to Nova",
        "onboarding.checklistFirstMessageHint":
          "Start with the job you described, or tap a suggestion below.",
        "onboarding.checklistUploadFile": "Add a file to your workspace",
        "onboarding.checklistUploadFileHint":
          "Attach a document, spreadsheet, or image to a chat.",
        "onboarding.checklistAutomation": "Create a scheduled automation",
        "onboarding.checklistAutomationHint":
          "A daily recap or weekly digest that runs on its own.",
        "onboarding.checklistConnect": "Connect an app or service",
        "onboarding.checklistConnectHint":
          "GitHub, Gmail, Telegram, and more in Settings.",
        "onboarding.checklistAllDone":
          "You're all set — everything below is yours to explore.",
      };
      let out = strings[key] ?? key;
      if (vars) {
        for (const [name, value] of Object.entries(vars)) {
          out = out.replace(`{{${name}}}`, String(value));
        }
      }
      return out;
    },
    locale: "en",
    setLanguage: vi.fn(),
  }),
}));

vi.mock("wouter", () => ({
  useLocation: () => ["/app", vi.fn()],
}));

// This suite runs in node (no DOM), so stub the dismissal storage the
// component reads on mount.
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "window", {
  value: {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      clear: () => storage.clear(),
    },
  },
  configurable: true,
});

function resetData() {
  data.computer = { chats: [], files: [], hasUserMessage: false };
  data.automations = [];
  data.composio = { toolkits: {} };
  data.telegram = { configured: false, chatId: null };
}

beforeEach(() => {
  resetData();
  window.localStorage.clear();
});

describe("GettingStartedChecklist", () => {
  it("starts with only the account item complete and shows progress", () => {
    const html = renderToStaticMarkup(<GettingStartedChecklist />);
    expect(html).toContain("Getting started with Nova");
    expect(html).toContain("1 of 5 done");
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain('aria-valuemax="5"');
    expect(html).toContain("Account created");
    expect(html).toContain("Send your first message to Nova");
    expect(html).toContain("Add a file to your workspace");
    expect(html).toContain("Create a scheduled automation");
    expect(html).toContain("Connect an app or service");
    // Unfinished items carry their hint; finished ones do not.
    expect(html).toContain("Attach a document, spreadsheet, or image to a chat.");
  });

  it("marks items complete from real workspace events", () => {
    data.computer = {
      chats: [{ id: "c1" }],
      files: [{ id: 1 }],
      hasUserMessage: true,
    };
    data.automations = [{ id: 7 }];
    data.composio = { toolkits: { github: { connected: true } } };
    expect(renderToStaticMarkup(<GettingStartedChecklist />)).toBe("");
  });

  it("does not count a configured but unlinked Telegram bot as a connection", () => {
    data.telegram = { configured: true, chatId: null };
    const html = renderToStaticMarkup(<GettingStartedChecklist />);
    expect(html).toContain("1 of 5 done");
  });

  it("counts Telegram as a connection only after its chat is linked", () => {
    data.telegram = { configured: true, chatId: "12345" };
    const html = renderToStaticMarkup(<GettingStartedChecklist />);
    expect(html).toContain("2 of 5 done");
  });

  it("does not count an onboarding-created chat without a sent message", () => {
    data.computer = {
      chats: [{ id: "empty-onboarding-chat" }],
      files: [],
      hasUserMessage: false,
    };
    const html = renderToStaticMarkup(<GettingStartedChecklist />);
    expect(html).toContain("1 of 5 done");
    expect(html).toContain("Send your first message to Nova");
  });

  it("renders nothing once dismissed on this browser", () => {
    window.localStorage.setItem("nova.gettingStartedDismissed.v1", "1");
    const html = renderToStaticMarkup(<GettingStartedChecklist />);
    expect(html).toBe("");
  });
});
