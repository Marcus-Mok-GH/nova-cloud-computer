import { describe, expect, it } from "vitest";
import {
  NOVA_WAITLIST_END_MS,
  isWaitlistActive,
  isWaitlistBypassed,
  isWaitlistGatedPath,
  msUntilWaitlistCloses,
  shouldShowWaitlist,
  waitlistEndMsLocal,
  waitlistReopenLabel,
} from "./waitlist";

/** Run `fn` with the process timezone swapped, then restore it. */
function withTimezone<T>(tz: string, fn: () => T): T {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

describe("waitlist window", () => {
  it("closes at local midnight on the reopen date", () => {
    const end = waitlistEndMsLocal();
    expect(end).toBe(new Date(2026, 11, 1).getTime());
    expect(isWaitlistActive(end - 1)).toBe(true);
    expect(isWaitlistActive(end)).toBe(false);
    expect(isWaitlistActive(end + 86_400_000)).toBe(false);
  });

  it("counts down to that instant and stops at zero", () => {
    const end = waitlistEndMsLocal();
    expect(msUntilWaitlistCloses(end - 5_000)).toBe(5_000);
    expect(msUntilWaitlistCloses(end)).toBe(0);
    expect(msUntilWaitlistCloses(end + 60_000)).toBe(0);
  });

  it("follows the visitor's own timezone instead of UTC", () => {
    // 1 December starts in Singapore at 16:00 UTC on 30 November. A visitor
    // there whose calendar says 1 December must already be through the gate,
    // even though midnight UTC has not arrived.
    withTimezone("Asia/Singapore", () => {
      expect(waitlistEndMsLocal()).toBe(Date.parse("2026-11-30T16:00:00.000Z"));
      expect(isWaitlistActive(Date.parse("2026-11-30T15:59:59.000Z"))).toBe(
        true
      );
      expect(isWaitlistActive(Date.parse("2026-11-30T16:00:00.000Z"))).toBe(
        false
      );
      // The UTC instant a UTC-built gate would have used still lies ahead.
      expect(NOVA_WAITLIST_END_MS).toBeGreaterThan(
        Date.parse("2026-11-30T16:00:00.000Z")
      );
    });
  });

  it("waits for local midnight on the same date behind UTC", () => {
    withTimezone("America/Los_Angeles", () => {
      expect(waitlistEndMsLocal()).toBe(Date.parse("2026-12-01T08:00:00.000Z"));
      expect(isWaitlistActive(Date.parse("2026-12-01T07:59:59.000Z"))).toBe(
        true
      );
      expect(isWaitlistActive(Date.parse("2026-12-01T08:00:00.000Z"))).toBe(
        false
      );
    });
  });

  it("labels the date the waitlist copy prints", () => {
    expect(waitlistReopenLabel()).toBe("1 December");
  });
});

describe("waitlist bypass", () => {
  it("serves the real product for the owner's override", () => {
    expect(isWaitlistBypassed("?waitlist=0")).toBe(true);
    expect(isWaitlistBypassed("?waitlist=off")).toBe(true);
    expect(isWaitlistBypassed("?waitlist=FALSE")).toBe(true);
    expect(isWaitlistBypassed("?foo=1&waitlist=0")).toBe(true);
  });

  it("ignores anything that is not an explicit off switch", () => {
    expect(isWaitlistBypassed("")).toBe(false);
    expect(isWaitlistBypassed(undefined)).toBe(false);
    expect(isWaitlistBypassed(null)).toBe(false);
    expect(isWaitlistBypassed("?waitlist=1")).toBe(false);
    expect(isWaitlistBypassed("?waitlist=")).toBe(false);
    expect(isWaitlistBypassed("?other=0")).toBe(false);
  });
});

describe("waitlist gated paths", () => {
  it("gates the routes that need the database", () => {
    for (const path of [
      "/sign-in",
      "/app",
      "/app/files",
      "/app/chats",
      "/app/billing",
      "/checkout",
    ]) {
      expect(isWaitlistGatedPath(path)).toBe(true);
    }
  });

  it("leaves the static routes open", () => {
    // The landing page is the way in, and the API docs need no database.
    for (const path of ["/", "/docs", "/docs/api", "/404", "/whatever"]) {
      expect(isWaitlistGatedPath(path)).toBe(false);
    }
    expect(isWaitlistGatedPath("")).toBe(false);
    expect(isWaitlistGatedPath(undefined)).toBe(false);
  });

  it("does not gate a path that merely starts with the same letters", () => {
    expect(isWaitlistGatedPath("/application")).toBe(false);
    expect(isWaitlistGatedPath("/sign-in-other")).toBe(false);
  });
});

describe("shouldShowWaitlist", () => {
  const justBeforeClose = () => waitlistEndMsLocal() - 60_000;

  it("shows the waitlist on a gated path while the window is open", () => {
    expect(shouldShowWaitlist("/app", "", justBeforeClose())).toBe(true);
    expect(shouldShowWaitlist("/sign-in", "", justBeforeClose())).toBe(true);
  });

  it("leaves the static routes alone while the window is open", () => {
    expect(shouldShowWaitlist("/", "", justBeforeClose())).toBe(false);
    expect(shouldShowWaitlist("/docs", "", justBeforeClose())).toBe(false);
  });

  it("restores the real product once the window closes", () => {
    expect(shouldShowWaitlist("/app", "", waitlistEndMsLocal())).toBe(false);
    expect(shouldShowWaitlist("/sign-in", "", waitlistEndMsLocal())).toBe(
      false
    );
  });

  it("honours the owner's override on a gated path", () => {
    expect(shouldShowWaitlist("/app", "?waitlist=0", justBeforeClose())).toBe(
      false
    );
    expect(shouldShowWaitlist("/app", "?waitlist=off", justBeforeClose())).toBe(
      false
    );
  });
});
