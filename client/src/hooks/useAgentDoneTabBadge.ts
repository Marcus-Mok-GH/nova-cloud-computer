import { useCallback, useEffect, useRef } from "react";
import {
  clearAgentDoneFavicon,
  isAgentDoneFavicon,
  isAgentDoneFaviconPending,
  rebaseAgentDoneFavicon,
  setAgentDoneFavicon,
  shouldShowAgentDoneBadge,
} from "@/lib/agentDoneFavicon";

function getFaviconLink(): HTMLLinkElement | null {
  return document.getElementById("app-favicon") as HTMLLinkElement | null;
}

function getTabState(): { tabHidden: boolean; hasFocus: boolean } {
  if (typeof document === "undefined")
    return { tabHidden: false, hasFocus: true };
  return {
    tabHidden: document.visibilityState === "hidden",
    hasFocus:
      typeof document.hasFocus === "function" ? document.hasFocus() : true,
  };
}

/**
 * Show the app's favicon with a red dot when a run finishes while the reader
 * is not looking at the tab. A completion the reader already saw does not
 * badge, and returning to the tab acknowledges the badge so it does not
 * reappear on the next tab switch.
 */
export function useAgentDoneTabBadge({
  chatId,
  isWorking,
}: {
  chatId: string | undefined;
  isWorking: boolean;
}) {
  const wasWorkingRef = useRef(isWorking);
  const runSettledRef = useRef(false);
  const lastChatIdRef = useRef(chatId);

  const refresh = useCallback(() => {
    if (typeof document === "undefined") return;
    const link = getFaviconLink();
    if (!link) return;

    const { tabHidden, hasFocus } = getTabState();
    if (
      !shouldShowAgentDoneBadge({
        runSettled: runSettledRef.current,
        tabHidden,
        hasFocus,
      })
    ) {
      // Acknowledge the completion and clear any applied badge.
      runSettledRef.current = false;
      clearAgentDoneFavicon(link);
      return;
    }

    if (isAgentDoneFaviconPending(link)) return;

    if (isAgentDoneFavicon(link)) {
      if (link.href.startsWith("data:image/png;base64,")) return;
      // The theme swapped the icon underneath the badge; rebase and redo it.
      rebaseAgentDoneFavicon(link);
      clearAgentDoneFavicon(link);
    }

    void setAgentDoneFavicon(link)
      .then(() => {
        if (
          !shouldShowAgentDoneBadge({
            runSettled: runSettledRef.current,
            tabHidden,
            hasFocus,
          })
        ) {
          runSettledRef.current = false;
          clearAgentDoneFavicon(link);
        }
      })
      .catch(() => {
        runSettledRef.current = false;
        clearAgentDoneFavicon(link);
      });
  }, []);

  // A chat switch must not read the previous chat's run as a completion.
  useEffect(() => {
    if (lastChatIdRef.current === chatId) return;
    lastChatIdRef.current = chatId;
    wasWorkingRef.current = isWorking;
    runSettledRef.current = false;
    clearAgentDoneFavicon(getFaviconLink());
  }, [chatId, isWorking]);

  useEffect(() => {
    if (!chatId) {
      wasWorkingRef.current = false;
      runSettledRef.current = false;
      clearAgentDoneFavicon(getFaviconLink());
      return;
    }

    if (isWorking) {
      wasWorkingRef.current = true;
      runSettledRef.current = false;
      clearAgentDoneFavicon(getFaviconLink());
      return;
    }

    if (wasWorkingRef.current) {
      wasWorkingRef.current = false;
      const { tabHidden, hasFocus } = getTabState();
      // Only a completion that happened while the reader was away is
      // badge-worthy; one seen in the foreground must not resurface later.
      runSettledRef.current = tabHidden || !hasFocus;
    }
    refresh();
  }, [isWorking, chatId, refresh]);

  useEffect(() => {
    const onVisibilityOrFocus = () => refresh();
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    window.addEventListener("focus", onVisibilityOrFocus);
    window.addEventListener("blur", onVisibilityOrFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      window.removeEventListener("focus", onVisibilityOrFocus);
      window.removeEventListener("blur", onVisibilityOrFocus);
      // Unmount: leave no badge or in-flight icon swap behind.
      wasWorkingRef.current = false;
      runSettledRef.current = false;
      clearAgentDoneFavicon(getFaviconLink());
    };
  }, [refresh]);
}
