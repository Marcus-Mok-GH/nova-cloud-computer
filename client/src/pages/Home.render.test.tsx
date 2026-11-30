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
  trpc: { useUtils: () => ({ auth: { me: { fetch: vi.fn() } } }) },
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
  it("renders the hero and every landing section", () => {
    const markup = renderToStaticMarkup(<Home />);
    // Hero
    expect(markup).toContain("An AI agent that works with your files and tasks.");
    expect(markup).toContain("Get started");
    expect(markup).toContain("Files and chats in one workspace");
    // Deep-dive rows
    expect(markup).toContain("Your work has a place to stay.");
    expect(markup).toContain("From a request to a finished file.");
    expect(markup).toContain("Let the routine take the next turn.");
    // How it works, channels, pricing, FAQ
    expect(markup).toContain("A small handoff can change your whole day.");
    expect(markup).toContain("Keep the conversation close.");
    expect(markup).toContain("Daily balance, or your own model.");
    // Real plan prices belong on the pricing section, not only behind sign-in.
    expect(markup).toContain("Free trial");
    expect(markup).toContain("$4.99");
    expect(markup).toContain("$7.99");
    expect(markup).toContain("$10.00 a day");
    expect(markup).toContain("What exactly is Nova?");
    // Developer callout and footer
    expect(markup).toContain("POST /api/v1/chat/completions");
    expect(markup).toContain("/docs/api");
    expect(markup).toContain(
      "Start with the task that has been waiting in another tab."
    );
    // Scroll-reveal hooks are in the static markup; the observer is installed
    // after mount, so a no-script render still shows every section.
    expect(markup).toContain("data-reveal");
    expect(markup).toContain("data-reveal-group");
    // The previous hero must not come back.
    expect(markup).not.toContain("Give your AI a computer of its own.");
  });

  it("shows the full canyon and tavern as a separate image below the hero content", () => {
    const markup = renderToStaticMarkup(<Home />);
    const pictureStart = markup.indexOf('<picture>');
    const pictureEnd = markup.indexOf('</picture>', pictureStart);
    const panorama = markup.slice(pictureStart, pictureEnd + '</picture>'.length);
    expect(panorama).toContain(
      'srcSet="/landing/canyon-tavern.avif" type="image/avif"'
    );
    expect(panorama).toContain('src="/landing/canyon-tavern.webp"');
    expect(panorama).toContain('alt=""');
    expect(panorama).toContain('width="1280" height="720"');
    expect(panorama).toContain('loading="lazy"');
    expect(markup.indexOf(panorama)).toBeGreaterThan(
      markup.indexOf("workspace-home.png")
    );
    expect(markup.indexOf(panorama)).toBeLessThan(
      markup.indexOf('id="connections"')
    );
  });

  it("renders captures from real Nova product screens", () => {
    const markup = renderToStaticMarkup(<Home />);
    expect(markup).toContain('src="/landing/workspace-home.png"');
    expect(markup).toContain('src="/landing/workspace-files.png"');
    expect(markup).toContain('src="/landing/workspace-chat.png"');
    expect(markup).toContain('src="/landing/workspace-automations.png"');
    expect(markup).toContain(
      "Nova&#x27;s file browser with a project document open in the built-in editor."
    );
    expect(markup).toContain('aria-controls="landing-mobile-nav"');
  });

  it("renders the connectors band and the hand-it-a-job section", () => {
    const markup = renderToStaticMarkup(<Home />);
    // Connectors the workspace can actually reach.
    expect(markup).toContain('aria-label="Connected services"');
    expect(markup).toContain(
      "Connect an account once and the agent can work inside it"
    );
    expect(markup).toContain("GitHub");
    expect(markup).toContain("Agent inbox");
    // Jobs section.
    expect(markup).toContain("Bring the task you keep putting off.");
    expect(markup).toContain("Research a question");
    expect(markup).toContain("Keep a routine running");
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
