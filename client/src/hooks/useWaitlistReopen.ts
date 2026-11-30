import { msUntilWaitlistCloses } from "@shared/waitlist";
import { useEffect, useState } from "react";

/**
 * Re-render once the waitlist window closes on THIS device.
 *
 * The gate compares the device clock against local midnight on the reopen
 * date, so it can close while a tab already sits on the waitlist page (left
 * open overnight, or the device's clock crossing midnight). Without this the
 * page stays put until a reload, which reads as "still locked" to a visitor
 * whose calendar already says the app is back.
 *
 * A timer covers the normal case; a focus / visibility check covers a phone or
 * laptop whose timers were paused while it slept. Pass whether the waitlist is
 * on screen: once it is not, the hook arms nothing, so it costs nothing after
 * launch and never re-renders a page that is not gated.
 */
export function useWaitlistReopen(showWaitlist: boolean): void {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!showWaitlist) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const recheck = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      const remaining = msUntilWaitlistCloses();
      // Already closed: force one render so the gate can fall away.
      if (remaining <= 0) {
        setTick(tick => tick + 1);
        return;
      }
      // Re-read the clock on wake; it may have changed since this was armed.
      timer = setTimeout(recheck, Math.min(remaining, 2_147_483_647));
    };

    recheck();
    const onVisible = () => {
      if (document.visibilityState === "visible") recheck();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", recheck);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", recheck);
    };
  }, [showWaitlist]);
}
