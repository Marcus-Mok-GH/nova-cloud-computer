import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The landing page's per-section view contract.
 *
 * Every section of the public page is its own VIEW of the canyon: a
 * different crop, a different grade, its own wash. The photo is CSS, so it
 * cannot be asserted from a render — but the HOOKS it depends on can: the
 * `landing-view` class on each section, and the crop/grade/wash values the
 * CSS assigns to each one.
 *
 * These hooks are load-bearing. If a section loses its `landing-view` class,
 * or a crop is edited so it no longer covers its section box, the photo
 * either vanishes or tiles into a visible repeat, and no test fails.
 */
const LANDING_CSS = path.resolve(process.cwd(), "client/src/index.css");
const LANDING_DIR = path.resolve(process.cwd(), "client/src/pages/landing");

/** Every section that carries its own view of the canyon. */
const VIEWS = [
  { id: "landing-hero", file: "Hero.tsx", hook: "landing-hero" },
  { id: "connections", file: "Connections.tsx", hook: 'id="connections"' },
  { id: "product", file: "DeepDives.tsx", hook: 'id="product"' },
  { id: "how-it-works", file: "HowItWorks.tsx", hook: 'id="how-it-works"' },
  { id: "uses", file: "Jobs.tsx", hook: 'id="uses"' },
  { id: "channels", file: "Channels.tsx", hook: 'id="channels"' },
  { id: "pricing", file: "Pricing.tsx", hook: 'id="pricing"' },
  { id: "faq", file: "Faq.tsx", hook: 'id="faq"' },
];

/** The rule block that assigns a section its own view values. */
function viewBlock(css: string, selector: string): string {
  const start = css.indexOf(`\n${selector} {\n`);
  expect(start, `no rule block for ${selector}`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("}", start) + 1);
}

describe("the landing page's per-section views", () => {
  const css = readFileSync(LANDING_CSS, "utf8");

  it("gives every section the view class its photo layer depends on", () => {
    for (const view of VIEWS) {
      const file = readFileSync(path.join(LANDING_DIR, view.file), "utf8");
      expect(file, `${view.file} is missing its view hook`).toContain(
        "landing-view"
      );
    }
  });

  it("keeps each section's own id or class that the CSS targets", () => {
    for (const view of VIEWS) {
      const file = readFileSync(path.join(LANDING_DIR, view.file), "utf8");
      expect(file, `${view.file} is missing ${view.hook}`).toContain(view.hook);
    }
  });

  it("gives every section its own crop and grade", () => {
    const crops = new Set<string>();
    for (const view of VIEWS) {
      const selector = view.id.startsWith("landing-") ? `.${view.id}` : `#${view.id}`;
      const block = viewBlock(css, selector);
      expect(block, `${selector} has no crop`).toMatch(/--v-size:\s*\d+% auto/);
      expect(block, `${selector} has no position`).toMatch(/--v-pos:\s*\d+% \d+%/);
      expect(block, `${selector} has no grade`).toMatch(/--v-grade:\s*saturate\(/);
      // A crop is the size AND the position: two sections can zoom to the
      // same scale and still frame completely different rock.
      crops.add(
        block.match(/--v-size:\s*(\d+% auto)/)![1] +
          block.match(/--v-pos:\s*(\d+% \d+%)/)![1]
      );
    }
    // Eight sections, eight crops: a shared crop would read as one repeated
    // texture rather than a sequence of places.
    expect(crops.size).toBe(VIEWS.length);
  });

  it("zooms every section far enough to clear the pale sky band", () => {
    // The panorama's top ~240 rows are near-white sky (luminance 234). A
    // crop that reaches into them renders as flat cream and the landscape
    // disappears. Every view must zoom past that band.
    for (const view of VIEWS) {
      const selector = view.id.startsWith("landing-") ? `.${view.id}` : `#${view.id}`;
      const block = viewBlock(css, selector);
      const pct = Number(block.match(/--v-size:\s*(\d+)% auto/)![1]);
      expect(pct, `${selector} is not zoomed past the sky`).toBeGreaterThanOrEqual(100);
    }
  });

  it("gives the midnight theme its own grade for every view", () => {
    for (const view of VIEWS) {
      const selector = view.id.startsWith("landing-") ? `.${view.id}` : `#${view.id}`;
      const start = css.indexOf(`[data-theme="midnight"] ${selector} {`);
      expect(start, `${selector} has no midnight grade`).toBeGreaterThan(-1);
      const block = css.slice(start, css.indexOf("}", start) + 1);
      expect(block, `${selector}'s midnight grade is missing`).toMatch(
        /--v-grade:\s*brightness\(/
      );
    }
  });

  it("keeps the copy's wash inside the level the text tolerates", () => {
    // The wash protects the copy. Measured on the rendered page, a heavier
    // wash than this fails contrast for the small body copy; a lighter one
    // leaves the text on bare rock.
    for (const view of VIEWS) {
      const selector = view.id.startsWith("landing-") ? `.${view.id}` : `#${view.id}`;
      const block = viewBlock(css, selector);
      const wash = Number(block.match(/--v-wash:\s*(\d+)%/)![1]);
      expect(wash, `${selector}'s wash is too heavy`).toBeLessThanOrEqual(92);
      expect(wash, `${selector}'s wash is too light`).toBeGreaterThanOrEqual(38);
    }
  });

  it("dissolves each view into the next instead of banding at the edges", () => {
    // A hard edge would cut the landscape off at every section boundary.
    const layer = css.slice(
      css.indexOf(".landing-view::before {"),
      css.indexOf(".landing-view::after {")
    );
    expect(layer).toContain("mask-image");
    expect(layer).toContain("linear-gradient(180deg");
    expect(layer).toContain("transparent 0");
    expect(layer).toContain("transparent 100%");
  });

  it("keeps the wash off the section's own gutters so the photo shows", () => {
    // The wash covers the copy's band only. Its horizontal mask leaves the
    // gutters bare, which is what lets the landscape read beside the copy.
    const layer = css.slice(
      css.indexOf(".landing-view::after {"),
      css.indexOf("/* ---- one view per section")
    );
    expect(layer).toContain("mask-image");
    expect(layer).toContain("linear-gradient(90deg");
    expect(layer).toContain("--v-gutter");
  });

  it("keeps the phone's gutter override, which an id selector would beat", () => {
    // The phone block restates `--v-gutter` per id: a single class-level
    // override would lose to the id selectors above it and leave bare rock
    // behind the copy.
    const phone = css.slice(
      css.indexOf("@media (max-width: 1023px) {"),
      css.length
    );
    // Every view has to be listed: the id selectors above outrank any
    // class-level rule, so a section missing from this list keeps the
    // desktop gutter and shows bare rock behind its copy on a phone.
    for (const view of VIEWS) {
      const selector = view.id.startsWith("landing-")
        ? `.${view.id}`
        : `#${view.id}`;
      expect(phone, `${selector} is missing from the phone block`).toContain(
        selector
      );
    }
    expect(phone).toContain("--v-gutter: 0px");
  });

  it("gives the hero copy a wash that travels with it and follows the theme", () => {
    // The wash belongs to the copy column, not the viewport, so it still
    // covers the headline once the page scrolls. It must also follow the
    // theme: hardcoding the cream left the midnight headline as light text
    // on a near-white panel.
    const hero = readFileSync(path.join(LANDING_DIR, "Hero.tsx"), "utf8");
    expect(hero).toContain("landing-hero-copy");

    const start = css.indexOf(".landing-hero-copy::before {");
    expect(start).toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf("}", start) + 1);
    expect(rule).toContain("radial-gradient");
    expect(rule).toContain("var(--canyon-wash)");
    expect(rule).not.toMatch(/oklch\(0\.981/);
  });

  it("washes the hero caption with a wash that travels with it", () => {
    const hero = readFileSync(path.join(LANDING_DIR, "Hero.tsx"), "utf8");
    expect(hero).toContain("landing-hero-caption");

    const start = css.indexOf(".landing-hero-caption::before {");
    expect(start).toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf("}", start) + 1);
    expect(rule).toContain("var(--canyon-wash)");
  });

  it("does not leave the old single fixed backdrop behind the sections", () => {
    // The page used to carry one fixed photo layer for the whole scroll.
    // It is gone now that each section owns its view; a leftover layer would
    // show through the gutters as a second, unrelated crop.
    const home = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/Home.tsx"),
      "utf8"
    );
    expect(home).not.toContain("landing-canyon-bg");
    expect(css).not.toContain(".landing-canyon-scrim");
  });
});
