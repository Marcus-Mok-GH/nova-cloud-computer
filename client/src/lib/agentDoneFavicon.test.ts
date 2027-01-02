// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  applyAgentDoneFavicon,
  clearAgentDoneFavicon,
  isAgentDoneFavicon,
  isAgentDoneFaviconPending,
  prepareAgentDoneFavicon,
  rebaseAgentDoneFavicon,
  restoreAgentDoneFavicon,
  shouldShowAgentDoneBadge,
} from "./agentDoneFavicon";

function favicon(href = "/favicon-32.png") {
  const link = document.createElement("link");
  link.rel = "icon";
  link.href = href;
  return link;
}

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
