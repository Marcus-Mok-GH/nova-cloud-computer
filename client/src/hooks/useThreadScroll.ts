import { useCallback, useEffect, useRef, useState } from "react";
import { pinChatToBottom } from "@/lib/chatScroll";
import {
  formatScrollEntry,
  installScrollDebug,
  isScrollDebug,
  scrollMetrics,
  type ScrollDebugEntry,
} from "@/lib/chatScrollDebug";

export type ThreadScroll = {
  /** The scrollable thread viewport. */
  viewportRef: React.RefObject<HTMLDivElement | null>;
  /** The thread's content box - the element whose height must be watched. */
  contentRef: React.RefObject<HTMLDivElement | null>;
  debugMode: boolean;
  debugEntries: ScrollDebugEntry[];
  showScrollToBottom: boolean;
  scrollToBottom: () => void;
  handleViewportScroll: () => void;
  markViewportGesture: () => void;
};

/**
 * Owns the chat viewport's "stay on the newest message" behaviour.
 *
 * The pin is driven by a ResizeObserver on the thread's content box and on
 * the viewport itself, not by a hand-listed set of render deps: every height
 * change - streamed text, a ledger row landing, an image decoding, a font
 * swap, a state swap that shrinks the thread and clamps the scroll - re-pins
 * while the reader is following, and nothing moves their view once they have
 * deliberately scrolled up the thread.
 *
 * The reader is only considered "scrolled up" when a wheel, touch or key
 * gesture is followed by a scroll that lands more than 120px off the bottom;
 * layout-driven scroll events (our own pin, a clamp after a shrink) never
 * abandon following.
 */
export function useThreadScroll(
  chatId: string | undefined,
  userScrolledUpRef: { current: boolean }
): ThreadScroll {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const programmaticScrollRef = useRef(false);
  const frameRef = useRef(0);
  const lastScrollGestureRef = useRef(0);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // Opt-in diagnostics: ?scrollDebug=1 on the chat URL.
  const debugMode = isScrollDebug();
  const [debugEntries, setDebugEntries] = useState<ScrollDebugEntry[]>([]);
  const pushDebug = useCallback((entry: ScrollDebugEntry) => {
    setDebugEntries(previous => [entry, ...previous].slice(0, 20));
  }, []);

  /** Pin the newest row now, then once more next frame (rows can grow after
   * this paint). Cancels any pin still pending so the "our own pin" flag is
   * always released by the last frame that actually ran. */
  const scrollToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (frameRef.current) cancelAnimationFrame(frameRef.current);
    programmaticScrollRef.current = true;
    const documentScroller = document.scrollingElement as HTMLElement | null;
    if (debugMode)
      pushDebug(
        formatScrollEntry(
          "PIN",
          `${scrollMetrics(el)} doc=${Math.round(documentScroller?.scrollTop ?? -1)}`
        )
      );
    pinChatToBottom(el, documentScroller);
    setShowScrollToBottom(false);
    frameRef.current = requestAnimationFrame(() => {
      if (debugMode) pushDebug(formatScrollEntry("PIN-RAF", scrollMetrics(el)));
      pinChatToBottom(el, documentScroller);
      programmaticScrollRef.current = false;
      frameRef.current = 0;
    });
  }, [debugMode, pushDebug]);

  // The single trigger for the pin. Observing the content box catches every
  // way the thread can grow or shrink; observing the viewport catches the
  // container resizing under it (an attachment tray, the on-screen keyboard).
  // Both re-register on chatId so entering a chat re-observes - and the
  // observer's initial delivery pins the freshly loaded thread.
  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (userScrolledUpRef.current) return;
      scrollToBottom();
    });
    observer.observe(viewport);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [chatId, scrollToBottom, userScrolledUpRef]);

  // A different conversation starts at its own bottom, never wherever the
  // previous one left the viewport.
  useEffect(() => {
    userScrolledUpRef.current = false;
    setShowScrollToBottom(false);
  }, [chatId, userScrolledUpRef]);

  const handleViewportScroll = useCallback(() => {
    const el = viewportRef.current;
    // Our own pin is not the user scrolling away from the run. Treating it as
    // such used to set the "user scrolled up" flag and stop all following.
    if (!el || programmaticScrollRef.current) return;
    // Layout changes (a tool row growing, an image decoding, a shrink
    // clamping the scroll) fire scroll events too. Only a real wheel/touch/key
    // gesture means the reader left the run deliberately; otherwise a passive
    // scroll at the top would set the flag and disable following for the rest
    // of the run.
    const gestureAge = Date.now() - lastScrollGestureRef.current;
    if (gestureAge > 700) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (debugMode)
      pushDebug(
        formatScrollEntry(
          "HANDLER",
          `distance=${Math.round(distance)} gestureAge=${gestureAge} ${scrollMetrics(el)}`
        )
      );
    userScrolledUpRef.current = distance > 120;
    setShowScrollToBottom(distance > 120);
  }, [debugMode, pushDebug, userScrolledUpRef]);

  const markViewportGesture = useCallback(() => {
    lastScrollGestureRef.current = Date.now();
  }, []);

  // ?scrollDebug=1 overlay: wraps the viewport's scrollTop setter and records
  // every scroll event in the document. Re-registers on chatId so the wrap
  // lands on the viewport of the chat being opened, not a previous one.
  useEffect(() => {
    if (!debugMode || !viewportRef.current) return;
    return installScrollDebug(
      viewportRef.current,
      () => userScrolledUpRef.current,
      pushDebug
    );
  }, [chatId, debugMode, pushDebug, userScrolledUpRef]);

  useEffect(
    () => () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
    },
    []
  );

  return {
    viewportRef,
    contentRef,
    debugMode,
    debugEntries,
    showScrollToBottom,
    scrollToBottom,
    handleViewportScroll,
    markViewportGesture,
  };
}
