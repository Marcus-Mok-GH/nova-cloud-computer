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

/**
 * Read a CSS opacity written as `.97` or `1`. `.97` is the NUMBER 0.97, so
 * the captured digits are a percentage, not a fraction - reading "97" as 97
 * and comparing it to 0.93 would let any value through.
 */
function cssOpacity(raw: string): number {
  return raw.startsWith(".") ? Number(`0${raw}`) : Number(raw);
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
    // A deleted grade leaves the section on the default filter, which reads
    // as one section among many going flat.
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

  it("puts the copy on opaque paper panels, not on a wash", () => {
    // A section-wide wash can only protect the copy by burying the photo it
    // is meant to reveal: measured on the rendered page, a band wash left
    // only 14% of the frame reading as photograph. The copy rides on opaque
    // panels instead, and the photo runs edge to edge.
    expect(css).not.toContain(".landing-view::after");
    expect(css).not.toContain("--v-wash");

    const start = css.indexOf(".landing-panel {");
    expect(start).toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf("}", start) + 1);
    // The panel must be opaque enough to carry the copy on its own.
    expect(rule).toContain("isolation: isolate");

    // The paper itself is on the panel's ::before.
    const paperStart = css.indexOf(".landing-panel::before {");
    expect(paperStart).toBeGreaterThan(-1);
    const paper = css.slice(paperStart, css.indexOf("}", paperStart) + 1);
    expect(paper).toContain("var(--canyon-wash)");
  });

  it("keeps every panel's paper opaque enough to carry the copy", () => {
    // The panel's opacity is the load-bearing number: below this the rock
    // shows through the paper and the small body copy loses contrast.
    const start = css.indexOf(".landing-panel::before {");
    expect(start).toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf("}", start) + 1);
    // The FALLBACK in `var(--v-panel, X)` is what a panel without an explicit
    // value uses, so it is the load-bearing number of the two.
    // `.97` in CSS is the NUMBER 0.97, so the captured digits are a
    // percentage, not a fraction: read them back as a decimal. Parsing "97"
    // as 97 and comparing it to 0.93 would let any value through.
    const opacities = [...rule.matchAll(/--v-panel,\s*(\.?[\d]+)\)/g)].map((m) =>
      cssOpacity(m[1])
    );
    expect(opacities.length).toBeGreaterThan(0);
    for (const o of opacities) {
      // The panel must be FULLY opaque. A neighbouring section's photo bleeds
      // past the section edge to make the transition, and a translucent panel
      // let that bleed tint the paper - which cost the small body copy its
      // contrast (measured: 5 desktop and 3 phone failures at 97%).
      expect(o, "the default panel is not opaque").toBe(1);
    }

    // Every panel rule that sets an opacity must clear the same bar.
    for (const m of css.matchAll(/\.landing-[a-z-]*::before \{[^}]*\}/g)) {
      const alphas = [...m[0].matchAll(/--v-panel,\s*(\.?[\d]+)\)/g)].map((x) =>
        cssOpacity(x[1])
      );
      for (const a of alphas) {
        expect(a, `a panel rule is not opaque: ${m[0].slice(0, 40)}`).toBe(1);
      }
    }
    for (const view of VIEWS) {
      const selector = view.id.startsWith("landing-") ? `.${view.id}` : `#${view.id}`;
      const block = viewBlock(css, selector);
      const panel = cssOpacity(block.match(/--v-panel:\s*(\.?[\d]+)/)![1]);
      expect(panel, `${selector}'s panel is not opaque`).toBe(1);

      // The midnight theme sets its own panel value; it must clear the same
      // bar, or the night copy sits on semi-transparent rock.
      const nightStart = css.indexOf(`[data-theme="midnight"] ${selector} {`);
      expect(nightStart, `${selector} has no midnight panel`).toBeGreaterThan(-1);
      const nightBlock = css.slice(nightStart, css.indexOf("}", nightStart) + 1);
      const nightPanel = cssOpacity(nightBlock.match(/--v-panel:\s*(\.?[\d]+)/)![1]);
      expect(nightPanel, `${selector}'s midnight panel is not opaque`).toBe(1);
    }
  });

  it("dissolves each view into the next instead of banding at the edges", () => {
    // A hard edge would cut the landscape off at every section boundary.
    const layer = css.slice(
      css.indexOf(".landing-view::before {"),
      css.indexOf(".landing-panel {")
    );
    expect(layer).toContain("mask-image");
    expect(layer).toContain("linear-gradient(180deg");
    expect(layer).toContain("transparent 0");
    expect(layer).toContain("transparent 100%");

    // The fade's share is the load-bearing number: at 14% it ate a quarter
    // of every section and left a washed band at each boundary, and at 3%
    // it cut too hard to read as a transition. 6% keeps the photograph and
    // still dissolves.
    const stops = [...layer.matchAll(/#000 (\d+)%/g)].map((m) => Number(m[1]));
    expect(stops.length).toBeGreaterThanOrEqual(2);
    expect(stops[0]).toBeGreaterThanOrEqual(8);
    expect(stops[1]).toBeLessThanOrEqual(92);

    // The layer must extend past the section's own box, so a section's fade
    // reveals the NEIGHBOURING section's photograph instead of the cream page
    // behind it. Without the overlap every boundary showed a pale band.
    expect(layer).toMatch(/inset:\s*-[\d.]+% 0/);
  });

  it("gives every copy block a panel to sit on", () => {
    // A panel on the section but not on the copy leaves that copy on bare
    // rock. Each section's copy blocks must carry the class themselves.
    const PANELLED = [
      { file: "Connections.tsx", min: 2 },
      { file: "DeepDives.tsx", min: 2 },
      { file: "HowItWorks.tsx", min: 2 },
      { file: "Jobs.tsx", min: 2 },
      { file: "Channels.tsx", min: 3 },
      { file: "Pricing.tsx", min: 3 },
      { file: "Faq.tsx", min: 1 },
    ];
    for (const { file, min } of PANELLED) {
      const source = readFileSync(path.join(LANDING_DIR, file), "utf8");
      const count = (source.match(/landing-panel/g) || []).length;
      expect(count, `${file} has too few copy panels`).toBeGreaterThanOrEqual(min);
    }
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
    // desktop crop and shows a different slice of the panorama on a phone.
    for (const view of VIEWS) {
      const selector = view.id.startsWith("landing-")
        ? `.${view.id}`
        : `#${view.id}`;
      expect(phone, `${selector} is missing from the phone block`).toContain(
        selector
      );
    }
    // A phone uses the portrait asset, not the wide panorama. Match the whole
    // filename: "grand-canyon-mobile" is a substring of nothing here, but
    // "grand-canyon" IS a substring of "grand-canyon-mobile", so a plain
    // `contains` would pass even if the phone pointed at the wide asset.
    expect(phone).toMatch(/grand-canyon-mobile\.(avif|webp)/);
    // ...and it must not point at the wide panorama for the photo layer.
    const imageBlock = phone.slice(0, phone.indexOf("}") + 1);
    expect(imageBlock).not.toMatch(/grand-canyon\.(avif|webp)/);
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

  it("keeps the photo layers BELOW every section's copy", () => {
    // The sections are siblings, and each one's photo layer is a
    // `z-index: -1` child that reaches past the seam so the fade can
    // uncover the neighbouring photograph. If a section creates its own
    // stacking context, that layer paints with the section as one unit in
    // DOM order - so the NEXT section's photograph lands on THIS section's
    // copy as a translucent wash. Measured on the rendered page, that
    // washed the connections strip's small grey text and muddied every
    // colour it touched (the copy rendered at rgb(98,80,92) instead of its
    // declared rgb(94,80,71), and the lead paragraph at rgb(137,132,125)
    // instead of rgb(94,80,71)).
    //
    // With no stacking context on the section, every photo layer is a
    // `z-index: -1` child of the shell's stacking context: they still
    // overlap each other in DOM order (so the dissolve works) and all of
    // them paint below all of the content.
    const start = css.indexOf(".landing-view {");
    expect(start).toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf("}", start) + 1);
    expect(rule).not.toMatch(/isolation:\s*isolate/);
    expect(rule).not.toMatch(/z-index:\s*[1-9]/);
    expect(rule).toContain("position: relative");

    // The layer itself must stay at z-index -1 so it sits under the copy.
    const layerStart = css.indexOf(".landing-view::before {");
    expect(layerStart).toBeGreaterThan(-1);
    const layer = css.slice(layerStart, css.indexOf("}", layerStart) + 1);
    expect(layer).toContain("z-index: -1");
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
