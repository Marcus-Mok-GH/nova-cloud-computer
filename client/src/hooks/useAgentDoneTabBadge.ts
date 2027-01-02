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

/**
 * Show the app's favicon with a red dot when a run finishes while the reader
 * is not looking at the tab. The dot stays until the tab is visible/focused or
 * a new run starts, so switching back to the tab does not require a reload.
 */
export function useAgentDoneTabBadge({
  chatId,
  agentIsWorking,
}: {
  chatId: string | undefined;
  agentIsWorking: boolean;
}) {
  const wasWorkingRef = useRef(agentIsWorking);
  const runSettledRef = useRef(false);
  const lastChatIdRef = useRef(chatId);

  const refresh = useCallback(() => {
    if (typeof document === "undefined") return;
    const link = getFaviconLink();
    if (!link) return;
    if (isAgentDoneFaviconPending(link)) return;

    rebaseAgentDoneFavicon(link);
    if (
      isAgentDoneFavicon(link) &&
      link.href.startsWith("data:image/png;base64,")
    ) {
      return;
    }
    if (isAgentDoneFavicon(link)) clearAgentDoneFavicon(link);

    if (
      !shouldShowAgentDoneBadge({
        runSettled: runSettledRef.current,
        tabHidden: document.visibilityState === "hidden",
        hasFocus: document.hasFocus(),
      })
    ) {
      clearAgentDoneFavicon(link);
      return;
    }

    if (isAgentDoneFavicon(link)) return;
    void setAgentDoneFavicon(link)
      .then(() => {
        if (
          !shouldShowAgentDoneBadge({
            runSettled: runSettledRef.current,
            tabHidden: document.visibilityState === "hidden",
            hasFocus: document.hasFocus(),
          })
        ) {
          clearAgentDoneFavicon(link);
        }
      })
      .catch(() => clearAgentDoneFavicon(link));
  }, []);

  // A chat switch must not read the previous chat's run as a completion.
  useEffect(() => {
    if (lastChatIdRef.current === chatId) return;
    lastChatIdRef.current = chatId;
    wasWorkingRef.current = agentIsWorking;
    runSettledRef.current = false;
    clearAgentDoneFavicon(getFaviconLink());
  }, [chatId, agentIsWorking]);

  useEffect(() => {
    if (!chatId) {
      wasWorkingRef.current = false;
      runSettledRef.current = false;
      clearAgentDoneFavicon(getFaviconLink());
      return;
    }

    if (agentIsWorking) {
      wasWorkingRef.current = true;
      runSettledRef.current = false;
      clearAgentDoneFavicon(getFaviconLink());
      return;
    }

    if (wasWorkingRef.current) {
      wasWorkingRef.current = false;
      runSettledRef.current = true;
    }
    refresh();
  }, [agentIsWorking, chatId, refresh]);

  useEffect(() => {
    const onVisibilityOrFocus = () => refresh();
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    window.addEventListener("focus", onVisibilityOrFocus);
    window.addEventListener("blur", onVisibilityOrFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      window.removeEventListener("focus", onVisibilityOrFocus);
      window.removeEventListener("blur", onVisibilityOrFocus);
    };
  }, [refresh]);
}
