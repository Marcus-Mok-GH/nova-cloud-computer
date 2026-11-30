import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The landing page's background contract.
 *
 * The page used to paint a different crop and grade of a canyon photograph
 * behind every section, with translucent paper panels on top. However the
 * crops were tuned, the result read as a patchwork: a colour step at each
 * join, rock texture showing through the copy, and a busy image competing
 * with the product screenshots. The page now sits on ONE calm surface - a
 * soft, theme-keyed gradient on the shell - and the canyon appears once, as a
 * framed photograph, instead of as wallpaper.
 *
 * The background is CSS, so these assertions read the stylesheet and the
 * section sources rather than a render.
 */
const ROOT = process.cwd();
const css = readFileSync(path.resolve(ROOT, "client/src/index.css"), "utf8");
const LANDING_DIR = path.resolve(ROOT, "client/src/pages/landing");

function block(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `no rule block for ${selector}`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("}", start) + 1);
}

function landingCss(): string {
  const start = css.indexOf("/* ---------------- Landing page");
  const end = css.indexOf("/* The /app overview");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return css.slice(start, end);
}

describe("the landing page background", () => {
  it("paints no photograph behind the sections", () => {
    const landing = landingCss();
    expect(landing).not.toMatch(/url\(/);
    expect(landing).not.toContain(".landing-view::before");
    expect(landing).not.toContain("--v-pos-x");
    expect(landing).not.toContain("--v-grade");
    // The retired wallpaper assets are gone, not just unreferenced.
    for (const file of ["canyon-warm", "canyon-warm-mobile"]) {
      for (const ext of ["avif", "webp"]) {
        expect(
          existsSync(path.resolve(ROOT, `client/public/landing/${file}.${ext}`)),
          `${file}.${ext} still ships`
        ).toBe(false);
      }
    }
  });

  it("puts one continuous, theme-keyed surface on the shell", () => {
    const shell = block(".landing-shell");
    expect(shell).toMatch(/background:[^;]*linear-gradient\(/);
    // Built from the theme tokens, so midnight cannot inherit a daylight wash.
    expect(shell).toContain("var(--background)");
    expect(shell).not.toMatch(/oklch\(/);
    const midnight = block('[data-theme="midnight"] .landing-shell');
    expect(midnight).toContain("--landing-mist");
  });

  it("keeps sections transparent so no band or seam crosses the page", () => {
    const view = block(".landing-view");
    expect(view).toContain("border-color: transparent");
    expect(view).not.toMatch(/background/);
    // Full-bleed dividers inside a section would draw the same seam.
    expect(landingCss()).toContain(".landing-view > .divide-y > * + *");
  });

  it("puts copy directly on the page, not on translucent panels", () => {
    const landing = landingCss();
    expect(landing).not.toContain("--v-panel");
    expect(landing).not.toContain("--canyon-wash");
    expect(landing).not.toMatch(/\.landing-(?:panel|hero-copy|hero-caption)::before/);
    for (const file of [
      "Hero.tsx",
      "Connections.tsx",
      "DeepDives.tsx",
      "HowItWorks.tsx",
      "Jobs.tsx",
      "Channels.tsx",
      "Pricing.tsx",
      "Faq.tsx",
      "SiteFooter.tsx",
    ]) {
      const source = readFileSync(path.join(LANDING_DIR, file), "utf8");
      expect(source, `${file} still uses a backdrop panel`).not.toMatch(
        /landing-panel|landing-hero-copy|landing-hero-caption/
      );
    }
  });

  it("frames the canyon once as a photograph, not as wallpaper", () => {
    const panorama = readFileSync(path.join(LANDING_DIR, "Panorama.tsx"), "utf8");
    expect(panorama).toContain("landing-panorama");
    expect(panorama).not.toContain("bg-card");
    const frame = block(".landing-panorama picture");
    expect(frame).toContain("border-radius");
    expect(frame).toContain("overflow: hidden");
  });

  it("keeps the developer callout solid", () => {
    expect(css).toMatch(/\n\.landing-invert \{[^}]*background: var\(--foreground\);/);
    expect(css).toMatch(/\n\.dark \.landing-invert \{[^}]*background: var\(--card\);/);
  });

  it("puts the eyebrow labels on an AA-passing ink", () => {
    // Ember on paper is 3.6:1; the deeper ember is 4.8:1 (4.5:1 on the mist).
    expect(landingCss()).toMatch(/\.landing-eyebrow \{[^}]*var\(--nova-ember-strong\)/);
    expect(readFileSync(path.join(LANDING_DIR, "shared.tsx"), "utf8")).toContain(
      "landing-eyebrow"
    );
  });
});
