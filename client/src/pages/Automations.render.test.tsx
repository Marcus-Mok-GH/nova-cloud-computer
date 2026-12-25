import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import Automations from "./Automations";
import { navItems } from "@/lib/nav";
import { en } from "@/i18n/en";

vi.mock("@/components/DashboardLayout", () => ({ default: ({ children }: { children: React.ReactNode }) => <main data-testid="automations-shell">{children}</main> }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

describe("Automations page", () => {
  it("renders the natural-language automation composer inside the dashboard shell", () => {
    const markup = renderToStaticMarkup(<Automations />);
    expect(markup).toContain('data-testid="automations-shell"');
    // The composer's title is the page's one top-level heading.
    expect(markup).toMatch(/<h1[^>]*>Tell Nova what to automate<\/h1>/);
    expect(markup).toContain("What should Nova do?");
    expect(markup).toContain("<textarea");
    expect(markup).toContain("Enter</button>");
  });

  it("is a primary-navigation destination, listed between Skills and Deployments", () => {
    const paths = navItems.map(item => item.path);
    const index = paths.indexOf("/app/automations");
    expect(index).toBeGreaterThan(-1);
    expect(paths[index - 1]).toBe("/app/skills");
    expect(paths[index + 1]).toBe("/app/deployments");
    const item = navItems[index];
    expect(en[item.labelKey]).toBe("Automations");
    expect(item.descriptionKey && en[item.descriptionKey]).toBe("Scheduled work");
  });

  it("is no longer a settings tab in the translations", () => {
    expect(Object.keys(en)).not.toContain("settings.tabs.automations");
  });

  it("is no longer promised by the settings page introduction", () => {
    expect(en["settings.hero.subtitle"]).not.toMatch(/recurring jobs|automation/i);
  });
});
