import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The landing page's per-section view contract.
 *
 * Every section of the public page paints the SAME warm canyon texture and
 * differs only by horizontal crop and grade. That is deliberate: the raw
 * photograph is bright cloud, then blue sky, then rock running from sunlit to
 * deep shadow, so a crop chosen from the section's height landed on a
 * different colour in every section - which is what made each join read as a
 * pale band or a colour step. One pre-graded texture means any crop is the
 * same orange rock.
 *
 * The photo is CSS, so it cannot be asserted from a render - but the hooks it
 * depends on can: the `landing-view` class on each section, the crop and
 * grade each section sets, and the geometry of the layer itself.
 */
const LANDING_CSS = path.resolve(process.cwd(), "client/src/index.css");
const LANDING_DIR = path.resolve(process.cwd(), "client/src/pages/landing");
const PUBLIC_DIR = path.resolve(process.cwd(), "client/public/landing");

const VIEWS = [
  { id: "landing-hero", file: "Hero.tsx", hook: "landing-hero" },
  { id: "connections", file: "Connections.tsx", hook: 'id="connections"' },
  { id: "product", file: "DeepDives.tsx", hook: 'id="product"' },
  { id: "how-it-works", file: "HowItWorks.tsx", hook: 'id="how-it-works"' },
  { id: "uses", file: "Jobs.tsx", hook: 'id="uses"' },
  { id: "channels", file: "Channels.tsx", hook: 'id="channels"' },
  { id: "pricing", file: "Pricing.tsx", hook: 'id="pricing"' },
  { id: "faq", file: "Faq.tsx", hook: 'id="faq"' },
  { id: "dev", file: "DevCallout.tsx", hook: 'id="dev"' },
  { id: "footer", file: "SiteFooter.tsx", hook: 'id="footer"' },
];

function selectorFor(id: string): string {
  return id.startsWith("landing-") ? `.${id}` : `#${id}`;
}

/** The rule block that assigns a section its own view values. */
function viewBlock(css: string, selector: string): string {
  const start = css.indexOf(`\n${selector} {\n`);
  expect(start, `no rule block for ${selector}`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("}", start) + 1);
}

/**
 * Read a unitless CSS opacity such as `.86`, `0.86` or `1`. A unit (`86%`,
 * `.86%`) or anything else is rejected rather than coerced, so a typo cannot
 * slip through the band check as a plausible fraction.
 */
function cssOpacity(raw: string): number {
  expect(raw, `opacity "${raw}" is not a unitless number`).toMatch(/^(?:\d+(?:\.\d+)?|\.\d+)$/);
  return Number(raw.startsWith(".") ? `0${raw}` : raw);
}

/** Dimensions of a WebP/AVIF file, so a re-encode cannot quietly ship a stub. */
function imageSize(file: string): { w: number; h: number } {
  const buf = readFileSync(file);
  const kind = buf.subarray(12, 16).toString("latin1");
  if (kind === "VP8 ") {
    return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
  }
  if (kind === "VP8L") {
    const bits = buf.readUInt32LE(21);
    return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
  }
  // VP8X (extended) and AVIF both carry a 24-bit canvas width/height.
  if (kind === "VP8X") {
    const w = buf.readUIntLE(24, 3) + 1;
    const h = buf.readUIntLE(27, 3) + 1;
    return { w, h };
  }
  const ispe = buf.indexOf("ispe");
  expect(ispe, `cannot read dimensions of ${file}`).toBeGreaterThan(-1);
  return { w: buf.readUInt32BE(ispe + 8), h: buf.readUInt32BE(ispe + 12) };
}

describe("the landing page's per-section views", () => {
  const css = readFileSync(LANDING_CSS, "utf8");

  it("gives every section the view class its photo layer depends on", () => {
    for (const view of VIEWS) {
      const file = readFileSync(path.join(LANDING_DIR, view.file), "utf8");
      expect(file, `${view.file} is missing its view hook`).toContain("landing-view");
      expect(file, `${view.file} is missing ${view.hook}`).toContain(view.hook);
    }
  });

  it("paints one pre-graded warm texture, not the raw photograph", () => {
    // The photograph's own top half is cloud and blue sky; sampling it per
    // section is what produced the pale bands at every join.
    const layer = viewBlock(css, ".landing-view::before");
    expect(layer).toContain("canyon-warm.avif");
    expect(layer).toContain("canyon-warm.webp");
    expect(layer).not.toContain("grand-canyon");
    // Height-based sizing keeps the rock at one lighting whatever the
    // section's height; only the horizontal crop varies.
    expect(layer).toMatch(/background-size:\s*180px 180px,\s*auto 100%/);
    expect(layer).toContain("background-position: 0 0, var(--v-pos-x");
    expect(layer).toContain("var(--v-grade");
  });

  it("ships a texture at a resolution that survives a tall section", () => {
    // `auto 100%` stretches the texture over the section's height, so a tall
    // section upscales it. The desktop texture is a 1:1 crop of the
    // photograph (3200x802) - anything smaller turns the stone to mush in the
    // tallest section, anything re-encoded at low quality loses the strata.
    for (const [file, minW, minH] of [
      ["canyon-warm.avif", 3000, 800],
      ["canyon-warm-mobile.avif", 1400, 1100],
    ] as const) {
      const full = path.join(PUBLIC_DIR, file);
      expect(statSync(full).size, `${file} is a stub`).toBeGreaterThan(20_000);
      const { w, h } = imageSize(full);
      expect(w, `${file} is too narrow`).toBeGreaterThanOrEqual(minW);
      expect(h, `${file} is too short`).toBeGreaterThanOrEqual(minH);
    }
  });

  it("crops every section differently without moving the vertical window", () => {
    const crops = new Set<string>();
    for (const view of VIEWS) {
      const selector = selectorFor(view.id);
      const block = viewBlock(css, selector);
      expect(block, `${selector} has no crop`).toMatch(/--v-pos-x:\s*\d+%/);
      expect(block, `${selector} has no grade`).toMatch(/--v-grade:\s*saturate\(/);
      // The vertical offset is shared on purpose - it is the horizontal crop
      // that makes one section read as a different place.
      expect(block, `${selector} overrides the shared vertical window`).not.toContain(
        "--v-pos-y"
      );
      crops.add(block.match(/--v-pos-x:\s*(\d+%)/)![1]);
    }
    // Ten sections, ten crops: a shared crop reads as one repeated texture.
    expect(crops.size).toBe(VIEWS.length);
  });

  it("gives the midnight theme its own grade for every view", () => {
    for (const view of VIEWS) {
      const selector = selectorFor(view.id);
      const start = css.indexOf(`[data-theme="midnight"] ${selector} {`);
      expect(start, `${selector} has no midnight grade`).toBeGreaterThan(-1);
      const block = css.slice(start, css.indexOf("}", start) + 1);
      expect(block, `${selector}'s midnight grade is missing`).toMatch(
        /--v-grade:\s*brightness\(/
      );
    }
  });

  it("feathers only the top edge, inside the section's own overhang", () => {
    // Sections overlap by 10%, so the top feather has to finish well inside
    // that or a transparent gap reveals the paper shell at the join.
    const layer = viewBlock(css, ".landing-view::before");
    const overhang = Number(layer.match(/inset:\s*-(\d+)% 0/)?.[1]);
    expect(overhang).toBe(10);
    const feather = Number(layer.match(/transparent 0, #000 (\d+)px/)?.[1]);
    expect(feather).toBeGreaterThan(0);
    // 40px is a fraction of a percent of any real section, far inside 10%.
    expect(feather).toBeLessThan(200);

    // The developer band reaches into the footer's dissolve; the footer's own
    // layer runs to the page edge with a top feather only.
    expect(viewBlock(css, "#dev::before")).toContain("inset: -10% 0 -60px");
    const footer = viewBlock(css, "#footer::before");
    expect(footer).toContain("inset: 0");
    expect(footer).toMatch(/linear-gradient\(180deg, transparent 0, #000 \d+px\)/);
  });

  it("drops the paper hairlines that would cross exposed rock", () => {
    // Sections carry `border-border`; over the photo that hairline is a pale
    // line straight across the canyon. So is the full-bleed `divide-y`
    // container that stacks a section's blocks.
    expect(viewBlock(css, ".landing-view")).toContain("border-color: transparent");
    const rule = css.slice(
      css.indexOf(".landing-view > .divide-y"),
      css.indexOf("}", css.indexOf(".landing-view > .divide-y > * + *")) + 1
    );
    expect(rule).toContain(".landing-view > .divide-y > * + *");
    expect(rule).toContain("border-top-color: transparent");
  });

  it("puts the copy on paper panels, not on a section wash", () => {
    // A section-wide wash can only protect the copy by burying the photo it
    // is meant to reveal: measured on the rendered page, a band wash left
    // only 14% of the frame reading as photograph.
    expect(css).not.toContain("--v-wash");

    const start = css.indexOf(".landing-panel {");
    expect(start).toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf("}", start) + 1);
    expect(rule).toContain("isolation: isolate");

    const paperStart = css.indexOf(".landing-panel::before {");
    expect(paperStart).toBeGreaterThan(-1);
    const paper = css.slice(paperStart, css.indexOf("}", paperStart) + 1);
    expect(paper).toContain("var(--canyon-wash)");
  });

  it("veils the paper so the rock reads through every copy block", () => {
    // Opaque paper turned the photograph into narrow strips between large
    // solid blocks: the canyon stopped reading as one image. A light veil
    // lets the rock through the copy surfaces. The floor is the legibility
    // limit for the smallest body copy; the ceiling is where the page reads
    // as solid blocks again. A value outside the band either hides the
    // photograph or costs the text its contrast.
    const FLOOR = 0.84;
    const CEILING = 0.88;

    const shell = viewBlock(css, ".landing-shell");
    expect(shell, "the shell does not set the panel veil").toMatch(/--v-panel:/);

    // Every declaration counts, including a section that opts out in one
    // theme or inside the phone block.
    const declared = [...css.matchAll(/--v-panel:\s*([^;\s]+)/g)].map((m) =>
      cssOpacity(m[1])
    );
    expect(declared.length).toBeGreaterThan(0);
    for (const a of declared) {
      expect(a, "the paper is too thin for the copy").toBeGreaterThanOrEqual(FLOOR);
      expect(a, "the paper is too heavy: the blocks read as solid again").toBeLessThanOrEqual(CEILING);
    }

    const DECLARED = cssOpacity(shell.match(/--v-panel:\s*([^;\s]+)/)![1]);
    for (const selector of [".landing-panel::before {", ".landing-hero-copy::before {"]) {
      const start = css.indexOf(selector);
      expect(start, `${selector} is missing`).toBeGreaterThan(-1);
      const rule = css.slice(start, css.indexOf("}", start) + 1);
      expect(rule).toContain("background: var(--canyon-wash)");
      // The fallback has to match the declared veil exactly, or a browser
      // that misses the variable renders a different page than the one
      // measured.
      const opacities = [...rule.matchAll(/opacity:\s*([^;]+);/g)].map((m) => m[1].trim());
      expect(opacities, `${selector} must set exactly one opacity`).toHaveLength(1);
      const fallback = opacities[0].match(/^var\(--v-panel,\s*([^)\s]+)\)$/);
      expect(fallback, `${selector} does not use the veil`).toBeTruthy();
      expect(cssOpacity(fallback![1]), `${selector}'s fallback drifted`).toBe(DECLARED);
    }
    // A later rule cannot quietly turn the paper solid again.
    expect(css).not.toMatch(/\.landing-(?:panel|hero-copy)[^{]*::before[^{]*\{[^}]*opacity:\s*1\s*;/);

    // The inverted developer callout is also a large surface over the photo;
    // keep its separate palette but give it the same slight transparency.
    for (const [selector, token] of [
      [".landing-invert {", "foreground"],
      [".dark .landing-invert {", "card"],
    ] as const) {
      const start = css.indexOf(selector);
      expect(start, `${selector} is missing`).toBeGreaterThan(-1);
      const rule = css.slice(start, css.indexOf("}", start) + 1);
      expect(rule).toContain(`background: color-mix(in srgb, var(--${token}) 90%, transparent)`);
    }
  });

  it("gives every copy block a panel to sit on", () => {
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

  it("keeps the photo layers BELOW every section's copy", () => {
    // The sections are siblings, and each one's photo layer reaches past the
    // seam so the feather can blend into the neighbouring view. If a section
    // creates its own stacking context, that layer paints with the section as
    // one unit in DOM order - so the NEXT section's photo lands on THIS
    // section's copy (measured: the connections text rendered at
    // rgb(98,80,92) instead of its declared rgb(94,80,71)).
    const rule = viewBlock(css, ".landing-view");
    expect(rule).not.toMatch(/isolation:\s*isolate/);
    expect(rule).not.toMatch(/z-index:\s*[1-9]/);
    expect(rule).toContain("position: relative");

    expect(viewBlock(css, ".landing-view::before")).toContain("z-index: -2");
  });

  it("uses the portrait texture on phones", () => {
    const phone = css.slice(css.indexOf("@media (max-width: 1023px) {"));
    expect(phone).toMatch(/canyon-warm-mobile\.avif/);
    expect(phone).not.toMatch(/(?<!-mobile)\.avif/);
    // Every view has to be listed: the id selectors above outrank any
    // class-level rule, so a section missing here keeps its desktop crop.
    for (const view of VIEWS) {
      const selector = selectorFor(view.id);
      expect(phone, `${selector} is missing from the phone block`).toContain(selector);
    }
    const phoneCrops = [...phone.matchAll(/--v-pos-x:\s*(\d+%)/g)].map((m) => m[1]);
    expect(new Set(phoneCrops).size).toBe(VIEWS.length);
  });

  it("gives the hero copy a wash that travels with it and follows the theme", () => {
    // The wash belongs to the copy column, not the viewport, so it still
    // covers the headline once the page scrolls, and it must follow the theme.
    const hero = readFileSync(path.join(LANDING_DIR, "Hero.tsx"), "utf8");
    expect(hero).toContain("landing-hero-copy");
    expect(hero).toContain("landing-hero-caption");

    for (const selector of [".landing-hero-copy::before {", ".landing-hero-caption::before {"]) {
      const start = css.indexOf(selector);
      expect(start, `${selector} is missing`).toBeGreaterThan(-1);
      const rule = css.slice(start, css.indexOf("}", start) + 1);
      expect(rule).toContain("var(--canyon-wash)");
      expect(rule).not.toMatch(/oklch\(0\.981/);
    }
  });

  it("does not leave the old single fixed backdrop behind the sections", () => {
    const home = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/Home.tsx"),
      "utf8"
    );
    expect(home).not.toContain("landing-canyon-bg");
    expect(css).not.toContain(".landing-canyon-scrim");
  });
});
