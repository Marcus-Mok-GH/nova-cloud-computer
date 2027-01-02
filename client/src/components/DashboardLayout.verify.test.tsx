import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";

let mockUser: {
  name: string;
  email: string;
  role?: "user" | "admin" | "developer";
} = { name: "Test", email: "t@t.com" };
let mockErrorLogs: unknown[] = [];
let mockPath = "/app/chats";
/** The billing.subscription payload the plan badge reads; null = still loading. */
let mockSubscription: { plan: "free" | "paid"; proAccess?: boolean } | null = {
  plan: "free",
};
/** The auth.onboarding payload; `needsCountry` gates the one-shot prompt. */
let mockOnboarding: {
  completed: boolean;
  source: string | null;
  useCase: string | null;
  experience: string | null;
  country: string | null;
  needsCountry: boolean;
  flowCompleted?: boolean;
  firstJob?: string | null;
  firstJobContext?: string | null;
} = {
  completed: true,
  source: null,
  useCase: null,
  experience: null,
  country: null,
  needsCountry: false,
  flowCompleted: false,
  firstJob: null,
  firstJobContext: null,
};

vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ loading: false, user: mockUser, logout: vi.fn() }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      setUsername: {
        useMutation: () => ({ isPending: false, mutate: vi.fn() }),
      },
      setPreferredLanguage: {
        useMutation: () => ({ isPending: false, mutate: vi.fn() }),
      },
      onboarding: { useQuery: () => ({ data: mockOnboarding }) },
    },
    workspace: {
      computer: {
        useQuery: () => ({
          data: {
            chats: [
              { id: 1, title: "Chat one", updatedAt: new Date().toISOString() },
            ],
            files: [{ id: 1, name: "a.txt" }],
          },
        }),
      },
    },
    usage: {
      status: {
        useQuery: () => ({
          data: { unlimited: false, usagePercent: 12, usageLimitUnits: 5_000 },
        }),
      },
    },
    billing: { subscription: { useQuery: () => ({ data: mockSubscription }) } },
    admin: { apiErrorLogs: { useQuery: () => ({ data: mockErrorLogs }) } },
    useUtils: () => ({ workspace: { computer: { invalidate: vi.fn() } } }),
  },
}));
vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn() }),
}));
// The prompt itself has its own render test; this file only gates WHEN it
// shows, and a Radix portal emits nothing under renderToStaticMarkup.
vi.mock("./CountryPromptModal", async () => {
  const { createElement } = await import("react");
  return {
    CountryPromptModal: () =>
      createElement("div", null, "Country prompt shown"),
  };
});
vi.mock("wouter", () => ({
  useLocation: () => [mockPath, vi.fn()],
  useSearch: () => "",
}));

vi.stubGlobal("window", {
  localStorage: { getItem: () => null, setItem: () => {} },
  innerWidth: 1200,
  addEventListener: () => {},
});

import DashboardLayout, {
  languageMenuRows,
  planMenuDevRow,
  planRows,
} from "./DashboardLayout";

describe("planMenuDevRow", () => {
  it("offers the Dev shortcut to the developer rank only", () => {
    expect(planMenuDevRow("developer")).toEqual({
      labelKey: "layout.dev.menuLabel",
      path: "/app/admin/database",
    });
    // The row is filtered out, never locked - other ranks must not see it.
    expect(planMenuDevRow("admin")).toBeNull();
    expect(planMenuDevRow("user")).toBeNull();
    expect(planMenuDevRow(undefined)).toBeNull();
  });
});

describe("planRows", () => {
  it("lists every tier for a free account, with Plus and Pro locked", () => {
    expect(planRows(false, false, "free")).toEqual([
      {
        id: "free",
        labelKey: "layout.plan.free",
        current: true,
        locked: false,
      },
      {
        id: "plus",
        labelKey: "layout.plan.plus",
        current: false,
        locked: true,
      },
      { id: "pro", labelKey: "layout.plan.pro", current: false, locked: true },
    ]);
  });

  it("marks Plus as current for a Plus subscriber, with Pro still locked", () => {
    expect(planRows(false, false, "plus")).toEqual([
      {
        id: "free",
        labelKey: "layout.plan.free",
        current: false,
        locked: false,
      },
      {
        id: "plus",
        labelKey: "layout.plan.plus",
        current: true,
        locked: false,
      },
      { id: "pro", labelKey: "layout.plan.pro", current: false, locked: true },
    ]);
  });

  it("marks Pro as current for a Pro subscriber, with nothing locked", () => {
    expect(planRows(true, false, "paid")).toEqual([
      {
        id: "free",
        labelKey: "layout.plan.free",
        current: false,
        locked: false,
      },
      {
        id: "plus",
        labelKey: "layout.plan.plus",
        current: false,
        locked: false,
      },
      { id: "pro", labelKey: "layout.plan.pro", current: true, locked: false },
    ]);
  });

  it("lets an operator's Pro access outrank their Plus subscription", () => {
    // Operators read proAccess true from the server regardless of their
    // subscription, so Pro is the current tier and nothing reads locked.
    expect(planRows(true, false, "plus")).toEqual([
      {
        id: "free",
        labelKey: "layout.plan.free",
        current: false,
        locked: false,
      },
      {
        id: "plus",
        labelKey: "layout.plan.plus",
        current: false,
        locked: false,
      },
      { id: "pro", labelKey: "layout.plan.pro", current: true, locked: false },
    ]);
  });

  it("adds the admin tier for admin accounts, with Pro unlocked through their Pro access", () => {
    expect(planRows(true, true, "paid")).toEqual([
      {
        id: "free",
        labelKey: "layout.plan.free",
        current: false,
        locked: false,
      },
      {
        id: "plus",
        labelKey: "layout.plan.plus",
        current: false,
        locked: false,
      },
      { id: "pro", labelKey: "layout.plan.pro", current: false, locked: false },
      {
        id: "admin",
        labelKey: "layout.plan.admin",
        current: true,
        locked: false,
      },
    ]);
  });

  it("keeps Pro locked for an operator the server did not grant Pro access", () => {
    // Unreachable in practice (the server sets proAccess for operators);
    // documents the row-derivation when the flag and the role disagree.
    expect(planRows(false, true, "free")).toEqual([
      {
        id: "free",
        labelKey: "layout.plan.free",
        current: false,
        locked: false,
      },
      {
        id: "plus",
        labelKey: "layout.plan.plus",
        current: false,
        locked: true,
      },
      { id: "pro", labelKey: "layout.plan.pro", current: false, locked: true },
      {
        id: "admin",
        labelKey: "layout.plan.admin",
        current: true,
        locked: false,
      },
    ]);
  });
});

describe("languageMenuRows", () => {
  const options = [
    { id: "en", label: "English", locale: "en" },
    { id: "de", label: "Deutsch", locale: "de" },
    {
      id: "ar",
      label: "\u0627\u0644\u0639\u0631\u0628\u064a\u0629",
      locale: "ar",
    },
  ];

  it("lists every language in registry order, marking the active one current", () => {
    expect(languageMenuRows(options, "de")).toEqual([
      { id: "en", label: "English", locale: "en", current: false },
      { id: "de", label: "Deutsch", locale: "de", current: true },
      {
        id: "ar",
        label: "\u0627\u0644\u0639\u0631\u0628\u064a\u0629",
        locale: "ar",
        current: false,
      },
    ]);
  });

  it("marks nothing current for an unknown language id", () => {
    expect(languageMenuRows(options, "xx").every(row => !row.current)).toBe(
      true
    );
  });

  it("returns no rows for an empty registry", () => {
    expect(languageMenuRows([], "en")).toEqual([]);
  });
});

describe("DashboardLayout single-menu check", () => {
  it("renders the tab menu and NOT the chat-history sidebar on /app/chats", () => {
    mockUser = { name: "Test", email: "t@t.com" };
    mockErrorLogs = [];
    mockPath = "/app/chats";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain('aria-label="Workspace navigation"');
    expect(html).toContain(">Chats<");
    expect(html).not.toContain('aria-label="Chat history"');
    expect(html).not.toContain("Your conversation history");
    // the only asides are the mobile drawer and desktop rail, both workspace navigation
    expect((html.match(/<aside/g) || []).length).toBe(2);
    expect(
      (html.match(/aria-label="Workspace navigation"/g) || []).length
    ).toBe(2);
    // the mobile drawer is hidden from md up and the desktop rail only shows from md up
    expect(html).toContain("md:hidden");
    // the desktop rail is a fully opaque surface (no see-through background)
    expect(html).toContain("hidden border-e border-border bg-muted ");
    // content is full width on phones (left padding only from md)
    expect(html).toMatch(/<main class="min-h-0 min-w-0 flex-1[^"]*md:ps-/);
  });
});

describe("DashboardLayout chat workspace top bar", () => {
  it("keeps the global top bar on the chat workspace", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain("<header");
    expect(html).toContain('aria-label="Your plan"');
    expect(html).toContain('aria-label="Account menu"');
    expect(html).toContain('aria-label="Open workspace menu"');
    expect(html).toContain("top-[calc(3.5rem+env(safe-area-inset-top))]");
  });

  it("keeps the global top bar on the other pages", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app/chats";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain("<header");
    expect(html).toContain('aria-label="Your plan"');
    expect(html).toContain('aria-label="Account menu"');
    expect(html).toContain("top-[calc(3.5rem+env(safe-area-inset-top))]");
  });
});

describe("DashboardLayout plan badge", () => {
  it("shows Pro beside the wordmark for a paid account, in the display serif", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app/billing";
    mockSubscription = { plan: "paid", proAccess: true };
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain('aria-label="Your plan"');
    expect(html).toContain(">Pro<");
    // The trigger shows the account's own tier only, never a list.
    expect(html).not.toContain(">Free</button>");
    // The trigger uses the brand display serif (DM Serif Display, weight 400
    // only — a font-bold serif would synthesise a doubled weight).
    expect(html).toMatch(/aria-label="Your plan"[\s\S]{0,400}nova-display/);
  });

  it("shows Free beside the wordmark for a free account", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app/billing";
    mockSubscription = { plan: "free" };
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain('aria-label="Your plan"');
    expect(html).toContain(">Free<");
    expect(html).not.toContain(">Pro<");
  });

  it("shows Admin beside the wordmark for an admin account, even on a free subscription", () => {
    mockUser = { name: "Owner", email: "owner@example.com", role: "admin" };
    mockPath = "/app/billing";
    mockSubscription = { plan: "free", proAccess: true };
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain('aria-label="Your plan"');
    // The admin tier is the account's own, so it is what the trigger shows.
    expect(html).toContain(">Admin<");
    expect(html).not.toContain(">Free<");
    expect(html).not.toContain(">Pro<");
  });

  it("shows Developer for a developer with a free subscription", () => {
    mockUser = { name: "Dev", email: "dev@example.com", role: "developer" };
    mockSubscription = { plan: "free", proAccess: true };
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain(">Developer<");
    expect(html).not.toContain(">Free<");
    const rows = planRows(true, true, "free", true);
    expect(rows.find(row => row.current)?.labelKey).toBe(
      "layout.plan.developer"
    );
    expect(rows.find(row => row.id === "pro")?.locked).toBe(false);
  });

  it("shows no admin tier to a standard user", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app/billing";
    mockSubscription = { plan: "paid", proAccess: true };
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).not.toContain(">Admin<");
  });

  it("renders no plan label until the plan is known, so a paying account never flashes Free", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app/billing";
    mockSubscription = null;
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain('aria-label="Your plan"');
    expect(html).not.toContain(">Free<");
    expect(html).not.toContain(">Pro<");
  });
});

describe("DashboardLayout one-shot country prompt", () => {
  it("shows the prompt to a legacy account the server flags", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app";
    mockOnboarding = {
      completed: true,
      source: null,
      useCase: null,
      experience: null,
      country: null,
      needsCountry: true,
    };
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain("Country prompt shown");
    mockOnboarding = {
      completed: true,
      source: null,
      useCase: null,
      experience: null,
      country: null,
      needsCountry: false,
    };
  });

  it("stays quiet once the prompt was answered or dismissed", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockPath = "/app";
    mockOnboarding = {
      completed: true,
      source: null,
      useCase: null,
      experience: null,
      country: "MX",
      needsCountry: false,
    };
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).not.toContain("Country prompt shown");
    mockOnboarding = {
      completed: true,
      source: null,
      useCase: null,
      experience: null,
      country: null,
      needsCountry: false,
    };
  });
});

describe("DashboardLayout sidebar profile", () => {
  it("puts a profile entry at the bottom of both menus", () => {
    mockUser = { name: "Test", email: "t@t.com" };
    mockPath = "/app";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    // mobile drawer + desktop rail
    expect((html.match(/aria-label="Profile"/g) || []).length).toBe(2);
    expect(html).toContain("t@t.com");
  });

  it("falls back to the display name when no username is set", () => {
    mockUser = { name: "Test Person", email: "t@t.com" };
    mockPath = "/app/chats";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain("Test Person");
  });
});

describe("DashboardLayout Automations entry", () => {
  it("lists Automations in both menus for a standard user and marks it active on its route", () => {
    mockUser = { name: "Test", email: "t@t.com" };
    mockErrorLogs = [];
    mockPath = "/app/automations";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    // Once in the desktop rail and once in the mobile drawer.
    const entries =
      html.match(/<button[^>]*aria-label="Automations"[^>]*>/g) ?? [];
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry).toContain('aria-current="page"');
    // Settings is a different destination and is not the current page here.
    const settings =
      html.match(/<button[^>]*aria-label="Settings"[^>]*>/g) ?? [];
    expect(settings).toHaveLength(2);
    for (const entry of settings) expect(entry).not.toContain("aria-current");
  });

  it("does not mark Automations active on the Settings route", () => {
    mockUser = { name: "Test", email: "t@t.com" };
    mockPath = "/app/settings";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    const entries =
      html.match(/<button[^>]*aria-label="Automations"[^>]*>/g) ?? [];
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry).not.toContain("aria-current");
  });
});

describe("DashboardLayout operator navigation", () => {
  it("shows an always-visible Notifications entry with a count badge for admins", () => {
    mockUser = { name: "Owner", email: "owner@example.com", role: "admin" };
    mockErrorLogs = [
      { id: 1, readAt: null },
      { id: 2, readAt: null },
      { id: 3, readAt: null },
    ];
    mockPath = "/app";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain(">Notifications<");
    expect(html).toContain('aria-label="Notifications, 3 unread"');
    expect(html).toContain(">Admin<");
  });

  it("does not ping for notifications that have already been read", () => {
    mockUser = { name: "Owner", email: "owner@example.com", role: "admin" };
    mockErrorLogs = [
      { id: 1, readAt: new Date("2026-12-27T00:00:00Z") },
      { id: 2, readAt: null },
      { id: 3, readAt: new Date("2026-12-27T01:00:00Z") },
    ];
    mockPath = "/app";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    // Only the one unread row counts toward the badge.
    expect(html).toContain('aria-label="Notifications, 1 unread"');
  });

  it("shows the Notifications entry for developers too", () => {
    mockUser = { name: "Dev", email: "dev@example.com", role: "developer" };
    mockErrorLogs = [];
    mockPath = "/app";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain(">Notifications<");
    // no badge pill when there are no errors
    expect(html).not.toContain("unread");
  });

  it("hides the Admin and Notifications entries from standard users", () => {
    mockUser = { name: "Test", email: "t@t.com", role: "user" };
    mockErrorLogs = [{ id: 1 }];
    mockPath = "/app";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).not.toContain(">Admin<");
    expect(html).not.toContain(">Notifications<");
  });

  it("marks the Notifications entry active on its route", () => {
    mockUser = { name: "Owner", email: "owner@example.com", role: "admin" };
    mockErrorLogs = [];
    mockPath = "/app/admin/notifications";
    const html = renderToStaticMarkup(
      <DashboardLayout>
        <div>content</div>
      </DashboardLayout>
    );
    expect(html).toContain('aria-label="Notifications"');
    // the notifications button carries aria-current="page" on its route
    expect(html).toMatch(
      /aria-label="Notifications"[^>]*aria-current="page"|aria-current="page"[^>]*aria-label="Notifications"/
    );
  });
});
