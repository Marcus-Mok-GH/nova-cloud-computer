import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Automations from "./Automations";
import { navItems } from "@/lib/nav";
import { en } from "@/i18n/en";

vi.mock("@/components/DashboardLayout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <main data-testid="automations-shell">{children}</main>
  ),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));
vi.mock("wouter", () => ({ useLocation: () => ["/app/automations", vi.fn()] }));

/** The page reads its rows with TanStack Query, so it needs a client. */
function renderPage(rows?: Array<Record<string, unknown>>) {
  const client = new QueryClient();
  // A seeded cache is the loaded state, so a server render can assert on rows
  // without running effects to fetch them.
  if (rows) client.setQueryData(["user-automations"], rows);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Automations />
    </QueryClientProvider>
  );
}

const row = {
  id: 3,
  name: "Weekly report",
  instructions: "Summarise the week.",
  frequency: "weekly",
  scheduleCron: "0 0 9 * * 1",
  scheduleTimezone: "UTC",
  enabled: true,
  scheduleActive: true,
  lastRunAt: null,
  lastError: null,
};

describe("Automations page", () => {
  it("renders the natural-language composer inside the dashboard shell", () => {
    const markup = renderPage();
    expect(markup).toContain('data-testid="automations-shell"');
    // The destination name is the page's one top-level heading.
    expect(markup).toMatch(/<h1[^>]*>Automations<\/h1>/);
    expect(markup).toContain('data-testid="automation-composer"');
    expect(markup).toContain("What should Nova do?");
    expect(markup).toContain("<textarea");
    expect(markup).toContain("Create automation</button>");
    // The manual editor is offered beside the list, for users who would
    // rather pick a time and timezone than describe them.
    expect(markup).toContain("Create manually");
  });

  it("offers ready-made requests while the composer is empty", () => {
    const markup = renderPage();
    expect(markup).toContain('data-testid="automation-examples"');
    for (const example of ["Weekly report", "Morning brief", "Tidy my files"]) {
      expect(markup).toContain(example);
    }
  });

  it("shows the list's loading skeleton until the automations arrive", () => {
    // A server render never resolves the query, which is exactly the state a
    // first visit shows: the list placeholder, not an empty-state claim.
    const markup = renderPage();
    expect(markup).toContain('data-testid="automations-loading"');
    expect(markup).not.toContain('data-testid="automations-empty"');
  });

  it("renders the scheduled rows and the header counts once loaded", () => {
    const markup = renderPage([
      row,
      { ...row, id: 4, name: "Morning brief", enabled: false },
    ]);
    expect(markup).toContain('data-testid="automation-3"');
    expect(markup).toContain('data-testid="automation-4"');
    expect(markup).toContain("1 scheduled");
    expect(markup).toContain("1 paused");
    expect(markup).not.toContain('data-testid="automations-empty"');
  });

  it("is a primary-navigation destination, listed between Skills and Deployments", () => {
    const paths = navItems.map(item => item.path);
    const index = paths.indexOf("/app/automations");
    expect(index).toBeGreaterThan(-1);
    expect(paths[index - 1]).toBe("/app/skills");
    expect(paths[index + 1]).toBe("/app/deployments");
    const item = navItems[index];
    expect(en[item.labelKey]).toBe("Automations");
    expect(item.descriptionKey && en[item.descriptionKey]).toBe(
      "Scheduled work"
    );
  });

  it("is no longer a settings tab in the translations", () => {
    expect(Object.keys(en)).not.toContain("settings.tabs.automations");
  });

  it("is no longer promised by the settings page introduction", () => {
    expect(en["settings.hero.subtitle"]).not.toMatch(
      /recurring jobs|automation/i
    );
  });
});
