// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyAgentDoneFavicon,
  clearAgentDoneFavicon,
  isAgentDoneFavicon,
  isAgentDoneFaviconPending,
  prepareAgentDoneFavicon,
  rebaseAgentDoneFavicon,
  restoreAgentDoneFavicon,
  setAgentDoneFavicon,
  shouldShowAgentDoneBadge,
} from "./agentDoneFavicon";

function favicon(href = "/favicon-32.png") {
  const link = document.createElement("link");
  link.rel = "icon";
  link.href = href;
  return link;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("agent done tab favicon", () => {
  it("marks the icon, applies the badge, and restores the original", () => {
    const link = favicon();
    expect(isAgentDoneFavicon(link)).toBe(false);

    const original = prepareAgentDoneFavicon(link);
    expect(original).toBeTruthy();
    expect(isAgentDoneFaviconPending(link)).toBe(true);
    applyAgentDoneFavicon(link, "data:image/png;base64,AAA");
    expect(isAgentDoneFaviconPending(link)).toBe(false);
    expect(isAgentDoneFavicon(link)).toBe(true);
    expect(link.href).toContain("data:image/png;base64,AAA");

    clearAgentDoneFavicon(link);
    expect(isAgentDoneFavicon(link)).toBe(false);
    expect(new URL(link.href).pathname).toBe("/favicon-32.png");
  });

  it("does not stack badges or lose the original on a repeated call", () => {
    const link = favicon();
    prepareAgentDoneFavicon(link);
    applyAgentDoneFavicon(link, "data:image/png;base64,AAA");

    expect(prepareAgentDoneFavicon(link)).toBeNull();
    restoreAgentDoneFavicon(link);
    expect(new URL(link.href).pathname).toBe("/favicon-32.png");
  });

  it("rebases after a theme change swaps the favicon", () => {
    const link = favicon("/favicon-32.png");
    prepareAgentDoneFavicon(link);
    link.href = "/favicon-dark-32.png";

    rebaseAgentDoneFavicon(link);
    clearAgentDoneFavicon(link);
    expect(new URL(link.href).pathname).toBe("/favicon-dark-32.png");
  });

  it("ignores an in-flight icon swap after a restore", async () => {
    const link = favicon();
    const original = link.href;

    class FakeImage {
      onload: (() => void) | null = null;
      naturalWidth = 32;
      naturalHeight = 32;
      constructor() {
        image = this;
      }
      set src(_value: string) {}
    }

    let image: FakeImage | undefined;
    vi.stubGlobal("Image", FakeImage);
    const context = {
      drawImage: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,NEW"
    );

    const pending = setAgentDoneFavicon(link);
    restoreAgentDoneFavicon(link);
    image?.onload?.();
    await pending;

    expect(isAgentDoneFavicon(link)).toBe(false);
    expect(link.href).toBe(original);
  });

  it("only shows while settled and the reader is away", () => {
    expect(
      shouldShowAgentDoneBadge({
        runSettled: true,
        tabHidden: true,
        hasFocus: true,
      })
    ).toBe(true);
    expect(
      shouldShowAgentDoneBadge({
        runSettled: true,
        tabHidden: false,
        hasFocus: false,
      })
    ).toBe(true);
    expect(
      shouldShowAgentDoneBadge({
        runSettled: true,
        tabHidden: false,
        hasFocus: true,
      })
    ).toBe(false);
    expect(
      shouldShowAgentDoneBadge({
        runSettled: false,
        tabHidden: true,
        hasFocus: false,
      })
    ).toBe(false);
  });
});
