/**
 * Browser-tab favicon for a finished agent turn that arrived while the reader
 * was not looking at the tab. Browsers cannot draw on a tab badge from a web
 * page, so the icon itself gets the dot: swap the favicon for a canvas copy of
 * the current icon with a small red marker in its top-left corner.
 */
const BADGE_MARKER = "data-nova-agent-done-favicon";
const originalHrefs = new WeakMap<HTMLLinkElement, string>();
const pendingLinks = new WeakSet<HTMLLinkElement>();
const generations = new WeakMap<HTMLLinkElement, number>();

export type AgentDoneBadgeState = {
  /** A run was working and has since settled. */
  runSettled: boolean;
  /** The tab is in the background. */
  tabHidden: boolean;
  /** The window has keyboard focus. */
  hasFocus: boolean;
};

export function isAgentDoneFavicon(
  link: HTMLLinkElement | null | undefined
): boolean {
  return link?.getAttribute(BADGE_MARKER) === "1";
}

export function isAgentDoneFaviconPending(
  link: HTMLLinkElement | null | undefined
): boolean {
  return Boolean(link && isAgentDoneFavicon(link) && pendingLinks.has(link));
}

export function shouldShowAgentDoneBadge({
  runSettled,
  tabHidden,
  hasFocus,
}: AgentDoneBadgeState): boolean {
  return runSettled && (tabHidden || !hasFocus);
}

function bumpGeneration(link: HTMLLinkElement): number {
  const next = (generations.get(link) ?? 0) + 1;
  generations.set(link, next);
  return next;
}

/**
 * Remember the current icon and mark it as badge-ready. The image itself is
 * still loaded by {@link setAgentDoneFavicon}; separating the two keeps the
 * state testable without canvas or image loading.
 */
export function prepareAgentDoneFavicon(
  link: HTMLLinkElement | null | undefined
): string | null {
  if (!link || isAgentDoneFavicon(link)) return null;
  const originalHref = link.href;
  if (!originalHref) return null;
  // Invalidate any older swap for this icon before starting a new one.
  bumpGeneration(link);
  originalHrefs.set(link, originalHref);
  pendingLinks.add(link);
  link.setAttribute(BADGE_MARKER, "1");
  return originalHref;
}

export function applyAgentDoneFavicon(
  link: HTMLLinkElement | null | undefined,
  dataUrl: string,
  generation?: number
): void {
  if (!link || !isAgentDoneFavicon(link) || !pendingLinks.has(link)) return;
  if (generation !== undefined && generations.get(link) !== generation) return;
  link.href = dataUrl;
  pendingLinks.delete(link);
}

export function restoreAgentDoneFavicon(
  link: HTMLLinkElement | null | undefined
): void {
  if (!link) return;
  // Any in-flight image callback must not apply after a restore/clear.
  bumpGeneration(link);
  if (!isAgentDoneFavicon(link)) return;
  const originalHref = originalHrefs.get(link);
  pendingLinks.delete(link);
  link.removeAttribute(BADGE_MARKER);
  if (originalHref) link.href = originalHref;
  originalHrefs.delete(link);
}

export function clearAgentDoneFavicon(
  link: HTMLLinkElement | null | undefined
): void {
  restoreAgentDoneFavicon(link);
}

/**
 * The boot script can replace the icon when the theme changes. If the marker
 * is still present but the href is no longer the badge, rebase the saved
 * original to the current icon so the next swap does not restore a stale icon.
 */
export function rebaseAgentDoneFavicon(
  link: HTMLLinkElement | null | undefined
): void {
  if (!link || !isAgentDoneFavicon(link)) return;
  if (link.href.startsWith("data:image/png;base64,")) return;
  originalHrefs.set(link, link.href);
}

/** Draw a small red dot in the icon's top-left corner and return its data URL. */
function badgeImageDataUrl(image: HTMLImageElement): string {
  const size = Math.max(
    32,
    image.naturalWidth || 32,
    image.naturalHeight || 32
  );
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable");

  context.drawImage(image, 0, 0, size, size);

  const dotRadius = Math.max(2, size * 0.16);
  const dotCenter = dotRadius * 0.92;
  context.beginPath();
  context.arc(dotCenter, dotCenter, dotRadius * 0.72, 0, Math.PI * 2);
  context.fillStyle = "#dc2626";
  context.fill();
  context.lineWidth = Math.max(1, size * 0.035);
  context.strokeStyle = "rgba(255,255,255,0.92)";
  context.stroke();

  return canvas.toDataURL("image/png");
}

/**
 * Replace the tab icon with the same icon plus a red dot. Resolves once the
 * swap is applied; rejects if the icon cannot be read or drawn, leaving the
 * original icon in place.
 */
export function setAgentDoneFavicon(
  link: HTMLLinkElement | null | undefined
): Promise<void> {
  return new Promise((resolve, reject) => {
    const originalHref = prepareAgentDoneFavicon(link);
    if (!link || !originalHref) {
      resolve();
      return;
    }
    const generation = generations.get(link) ?? 0;

    const image = new Image();
    image.onload = () => {
      try {
        applyAgentDoneFavicon(link, badgeImageDataUrl(image), generation);
        resolve();
      } catch (error) {
        restoreAgentDoneFavicon(link);
        reject(
          error instanceof Error ? error : new Error("Could not badge favicon")
        );
      }
    };
    image.onerror = () => {
      restoreAgentDoneFavicon(link);
      reject(new Error("Could not load favicon"));
    };
    image.src = originalHref;
  });
}
