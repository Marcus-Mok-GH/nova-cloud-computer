import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const css = readFileSync(path.resolve(ROOT, "client/src/index.css"), "utf8");
const landing = css.slice(
  css.indexOf("/* ---------------- Landing page"),
  css.indexOf("/* The /app overview")
);

describe("the editorial landing page system", () => {
  it("uses theme tokens for paper, ink, and legible accent labels", () => {
    expect(landing).toContain("background: var(--background)");
    expect(landing).toContain("--landing-ink: var(--nova-ember-strong)");
    expect(landing).toContain("--landing-ink: var(--nova-sunrise)");
    expect(landing).toContain("color: var(--landing-ink)");
  });

  it("features a dark real-product stage with responsive screenshots", () => {
    expect(landing).toContain(".landing-stage");
    expect(landing).toContain(".landing-stage-image img");
    expect(landing).toMatch(/aspect-ratio:\s*1100\s*\/\s*760/);
    expect(landing).toContain(
      '.landing-stage-tabs button[aria-pressed="true"]'
    );
    expect(landing).toContain("@media (max-width: 860px)");
  });

  it("keeps sections on the same surface and artwork free of overlays", () => {
    expect(landing).not.toContain("url(");
    expect(landing).not.toContain("landing-view::before");
    expect(landing).not.toContain("--v-pos-x");
    expect(landing).not.toContain("--v-grade");
  });

  it("uses simple dividers, an aligned pricing band, and a distinct footer", () => {
    expect(landing).toContain(".landing-steps li");
    expect(landing).toContain(".landing-shell .prices");
    expect(landing).toContain(".landing-shell .footer");
    expect(landing).toContain(".landing-shell .faq");
  });

  it("clears the sticky nav when an anchor link jumps to a section", () => {
    // The nav is 72px + a hairline; a jump that lands the heading at the
    // viewport top hides it behind the sticky bar.
    expect(landing).toMatch(
      /\.landing-shell section\[id\][^{]*\{[^}]*scroll-margin-top:\s*5\.5rem/
    );
    expect(landing).toContain(".landing-shell aside[id]");
    expect(landing).toContain(".landing-shell footer[id]");
  });

  it("gives every interactive landing control a touch-sized target", () => {
    // 44px for primary controls (WCAG 2.5.5 / platform HIG), 32px floor for
    // dense footer utility links (clears the 24px WCAG 2.5.8 AA minimum).
    expect(landing).toMatch(/\.landing-text-link \{[^}]*min-height: 44px/s);
    expect(landing).toMatch(
      /\.landing-shell \.footer-bottom a \{[^}]*min-height: 32px/s
    );
    expect(landing).toMatch(/\.landing-shell \.dev a \{[^}]*min-height: 44px/s);
  });

  it("bumps the small uppercase labels up on phones", () => {
    expect(landing).toMatch(
      /@media \(max-width: 560px\)[\s\S]*?\.landing-shell \.meta \{[\s\S]*?font-size: 12px/
    );
  });
});
