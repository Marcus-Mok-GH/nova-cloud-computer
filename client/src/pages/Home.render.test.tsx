import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Home from "./Home";
import SignIn from "./SignIn";

const authState = vi.hoisted(() => ({ isAuthenticated: false }));

vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({
    isAuthenticated: authState.isAuthenticated,
    loading: false,
  }),
}));
vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), switchable: true }),
}));
vi.mock("@/lib/neonAuth", () => ({ neonAuth: null }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ auth: { me: { fetch: vi.fn() } } }),
    referral: { claim: { useMutation: () => ({ mutateAsync: () => Promise.resolve() }) } },
  },
}));
vi.mock("@/lib/authCallbackUrl", () => ({
  getMagicLinkCallbackUrl: () => "http://localhost/cb",
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/", vi.fn()],
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));

afterEach(() => {
  authState.isAuthenticated = false;
});

describe("landing and sign-in render", () => {
  it("starts with the agent tour, then explains the workflow and pricing", () => {
    const markup = renderToStaticMarkup(<Home />);
    expect(markup).toContain('href="#main"');
    // Scoped to the hero block: the nav's own CTA must not satisfy this.
    const hero = markup.slice(
      markup.indexOf('class="landing-intro'),
      markup.indexOf('id="product"')
    );
    expect(hero).toContain("Get started");
    const anchors = [
      "product",
      "connections",
      "how-it-works",
      "channels",
      "jobs",
      "pricing",
      "faq",
      "developers",
      "footer",
    ];
    const offsets = anchors.map(id => markup.indexOf(`id="${id}"`));
    expect(
      offsets.every((offset, index) => offset > (offsets[index - 1] ?? 0))
    ).toBe(true);
    expect(markup).not.toContain("canyon-tavern");
    expect(markup).toContain("Free trial");
    expect(markup).toContain("$4.99");
    expect(markup).toContain("$7.49");
    expect(markup).toContain("$9.98");
    expect(markup).toContain("1.5x usage");
    expect(markup).toContain("2x usage");
    expect(markup).toContain("What exactly is Nova?");
    expect(markup).toContain('href="/docs/api"');
  });

  it("renders the real agent screen before JavaScript and exposes three tour choices", () => {
    const markup = renderToStaticMarkup(<Home />);
    expect(markup).toContain('src="/landing/workspace-chat.png"');
    expect(markup).not.toContain('src="/landing/workspace-files.png"');
    expect(markup).not.toContain('src="/landing/workspace-automations.png"');
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(markup.match(/aria-pressed="false"/g)).toHaveLength(2);
    expect(markup).toContain('aria-controls="landing-mobile-nav"');
    // Touch sizing: nav controls grow to 44px below lg, the menu's links and
    // language select reach 44px, and the brand hit area matches.
    expect(markup).toContain("grid size-11 place-items-center rounded-full");
    expect(markup).toContain("lg:size-9");
    expect(markup).toContain("rounded-lg px-3 py-3 text-foreground");
    expect(markup).toContain("h-11 w-full rounded-md border");
    expect(markup).toContain("flex min-h-11 items-center gap-2.5");
    expect(markup).toContain('aria-label="Connected services"');
    expect(markup).toContain("GitHub");
    expect(markup).toContain("Agent inbox");
  });

  it("renders the language selectors for guests and signed-in visitors", () => {
    for (const isAuthenticated of [false, true]) {
      authState.isAuthenticated = isAuthenticated;
      const markup = renderToStaticMarkup(<Home />);

      expect(markup).toContain('id="landing-language-desktop"');
      expect(markup).toContain('id="landing-language-mobile"');
      expect(markup).toContain('<option value="es" lang="es">Español</option>');
      expect(markup).toContain(
        isAuthenticated ? "Open workspace" : "Get started"
      );
      // Every CTA shares one ternary: the opposite label must be absent page-wide.
      expect(markup).not.toContain(
        isAuthenticated ? "Get started" : "Open workspace"
      );
    }
  });

  it("shows the concrete jobs a visitor can hand over, with the hero proof points", () => {
    const markup = renderToStaticMarkup(<Home />);
    const jobs = markup.slice(
      markup.indexOf('id="jobs"'),
      markup.indexOf('id="pricing"')
    );
    // Six concrete examples, numbered in reading order.
    for (const title of [
      "Research a question",
      "Make sense of a document",
      "Write and run code",
      "Answer its own mail",
      "Keep a routine running",
      "Ship something small",
    ]) {
      expect(jobs).toContain(title);
    }
    expect(jobs.match(/<li>/g)?.length).toBeGreaterThanOrEqual(6);
    // The hero's unused proof points now render beside the CTA.
    expect(markup).toContain("Files and chats in one workspace");
    expect(markup).toContain("Tasks continue in the cloud");
    // And the dark stage closes with the infrastructure the claims rest on.
    for (const point of [
      "Persistent storage with Neon",
      "Isolated execution with E2B",
      "Bring your own model provider",
    ]) {
      expect(markup).toContain(point);
    }
  });

  it("renders the Zo-style sign-in page", () => {
    const markup = renderToStaticMarkup(<SignIn />);
    expect(markup).toContain("Get started with Nova.");
    expect(markup).toContain("Create my account");
    expect(markup).toContain("you@example.com");
    // A visitor who clicked "Get started" must be told this creates an account,
    // that the trial is free, and that no card is needed - the page used to read
    // as a login wall for accounts that already exist.
    expect(markup).toContain("create your account automatically");
    expect(markup).toContain("free 14-day trial");
    expect(markup).toContain("no card required");
    expect(markup).not.toContain("Sign in to Nova.");
    expect(markup).not.toContain("Email me a sign-in code");
  });
});
