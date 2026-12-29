import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";

let mockOnboarding: {
  completed: boolean;
  source: string | null;
  useCase: string | null;
  experience: string | null;
  country: string | null;
  needsCountry: boolean;
  flowCompleted: boolean;
  firstJob: string | null;
  firstJobContext: string | null;
} = {
  completed: true,
  source: null,
  useCase: null,
  experience: null,
  country: null,
  needsCountry: false,
  flowCompleted: true,
  firstJob: "Draft a launch plan for my app",
  firstJobContext: "For freelancers",
};
let mockOnboardingLoading = false;

vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({
    loading: false,
    user: { id: 1, name: "Test", email: "t@t.com", username: "test", role: "user" },
    logout: vi.fn(),
  }),
}));
// The real layout reads window.localStorage during render; this file pins
// Profile's own replay card, so the shell is a passthrough (as in
// Files.render.test).
vi.mock("@/components/DashboardLayout", async () => {
  const { createElement } = await import("react");
  return {
    default: ({ children }: { children?: React.ReactNode }) =>
      createElement("main", null, children),
  };
});
vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      setUsername: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
      setPreferredLanguage: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
      onboarding: {
        useQuery: () => ({ data: mockOnboarding, isLoading: mockOnboardingLoading }),
      },
    },
    workspace: {
      computer: { useQuery: () => ({ data: { chats: [], files: [] } }) },
    },
    usage: {
      status: { useQuery: () => ({ data: { unlimited: false, usagePercent: 12, usageLimitUnits: 5_000 } }) },
    },
    billing: { subscription: { useQuery: () => ({ data: { plan: "free", proAccess: false } }) } },
    admin: { apiErrorLogs: { useQuery: () => ({ data: [] }) } },
    useUtils: () => ({
      auth: { me: { setData: vi.fn() } },
      workspace: { computer: { invalidate: vi.fn() } },
    }),
  },
}));
vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn() }),
}));
vi.mock("@/contexts/LanguageContext", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string | number>) => {
      const strings: Record<string, string> = {
        "onboarding.replayTitle": "Getting started",
        "onboarding.replayBody":
          "Revisit the short tour that set up your workspace: what Nova can do, and the first job you gave it.",
        "onboarding.replayAction": "Replay the tour",
        "onboarding.replayCaptured": "First job: {{job}}",
      };
      const template = strings[key] ?? key;
      return vars?.job ? template.replace("{{job}}", String(vars.job)) : template;
    },
    locale: "en",
    setLanguage: vi.fn(),
  }),
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/app/profile", vi.fn()],
  useSearch: () => "",
}));
vi.mock("@/components/UsernamePrompt", async () => {
  const { createElement } = await import("react");
  return { UsernamePrompt: () => createElement("div", null, "username prompt") };
});
vi.mock("@/components/OnboardingFlow", async () => {
  const { createElement } = await import("react");
  return {
    OnboardingFlow: () => createElement("div", null, "first-run flow"),
    ONBOARDING_FLOW_SEEN_KEY: "nova.onboardingFlow.v1",
  };
});
vi.mock("@/components/OnboardingModal", async () => {
  const { createElement } = await import("react");
  return { OnboardingModal: () => createElement("div", null, "onboarding modal") };
});
vi.mock("@/components/CountryPromptModal", async () => {
  const { createElement } = await import("react");
  return { CountryPromptModal: () => createElement("div", null, "country prompt") };
});

import Profile from "./Profile";

describe("Profile onboarding replay", () => {
  it("offers a replay of the first-run tour with the captured first job", () => {
    const html = renderToStaticMarkup(<Profile />);
    expect(html).toContain("Getting started");
    expect(html).toContain("Replay the tour");
    expect(html).toContain("First job: Draft a launch plan for my app");
    // The flow itself stays closed until the replay is chosen.
    expect(html).not.toContain("first-run flow");
  });

  it("still offers the replay when no job was captured", () => {
    mockOnboarding = { ...mockOnboarding, firstJob: null, firstJobContext: null };
    const html = renderToStaticMarkup(<Profile />);
    expect(html).toContain("Replay the tour");
    expect(html).not.toContain("First job:");
    expect(html).not.toContain('disabled=""');
  });

  it("disables replay until saved onboarding answers have loaded", () => {
    mockOnboardingLoading = true;
    const html = renderToStaticMarkup(<Profile />);
    expect(html).toContain('disabled=""');
  });
});
