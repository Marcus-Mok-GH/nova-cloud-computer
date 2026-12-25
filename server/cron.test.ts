import { describe, expect, it } from "vitest";
import {
  isValidCron,
  nextCronFireAfter,
  nextCronFireAfterInTimezone,
  parseCron,
  zonedWallTimeToUtcMs,
} from "./cron";

describe("isValidCron", () => {
  it("accepts every schedule the automation planner can emit", () => {
    for (const cron of [
      "0 0 * * * *", // hourly
      "0 0 9 * * *", // daily
      "0 0 9 * * 1-5", // weekdays
      "0 0 9 * * 1", // weekly
      "0 */15 9 * * *", // stepped minutes
      "0 0 9-17 * * *", // hour range
    ]) {
      expect(isValidCron(cron), cron).toBe(true);
    }
  });

  it("rejects out-of-range fields that a regex alone would accept", () => {
    for (const cron of [
      "0 60 9 * * *", // minute 60
      "0 0 24 * * *", // hour 24
      "0 0 9 * 13 *", // month 13
      "0 0 9 32 * *", // day 32
      "0 0 9 * * 8", // weekday 8
      "0 0 9 * * 5-9", // weekday range past 7
    ]) {
      expect(isValidCron(cron), cron).toBe(false);
    }
  });

  it("expands a bare value with a step to the field maximum", () => {
    // 0/15 in minutes must mean 0,15,30,45 - not just minute 0, which would
    // turn an every-15-minutes schedule into an hourly one.
    expect(isValidCron("0 0/15 * * * *")).toBe(true);
    expect(
      nextCronFireAfter("0 0/15 * * * *", new Date("2026-08-18T08:07:00.000Z"))
    ).toEqual(new Date("2026-08-18T08:15:00.000Z"));
    expect(
      nextCronFireAfter("0 0/15 * * * *", new Date("2026-08-18T08:46:00.000Z"))
    ).toEqual(new Date("2026-08-18T09:00:00.000Z"));
  });

  it("resolves leap-day schedules that fall beyond a single year", () => {
    // From 2026-01-01 the next Feb 29 is in 2028 - beyond the old 366-day
    // cap, which made this schedule permanently unrunnable.
    expect(
      nextCronFireAfter("0 0 9 29 2 *", new Date("2026-01-01T00:00:00.000Z"))
    ).toEqual(new Date("2028-02-29T09:00:00.000Z"));
  });

  it("rejects shapes the scheduler cannot walk", () => {
    for (const cron of [
      "0 60 9 * *", // 5 fields
      "30 0 9 * * *", // non-zero seconds
      "0 0 9 * * * extra", // 7 fields
      "not a cron",
      "",
      "0 0 9 * * MON", // named day
      "0 -5 * * * *", // range with an empty low end
      "0 5- * * * *", // range with an empty high end
      "0 1-5-9 * * * *", // extra range segment
      "0 /5 * * * *", // step with no base value
    ]) {
      expect(isValidCron(cron), cron).toBe(false);
    }
  });
});

describe("parseCron", () => {
  it("maps day-of-week 7 to Sunday", () => {
    const schedule = parseCron("0 0 9 * * 7");
    expect(schedule).not.toBeNull();
    expect(schedule!.daysOfWeek).toEqual(new Set([0]));
  });

  it("keeps both day fields null when neither is restricted", () => {
    const schedule = parseCron("0 0 9 * * *");
    expect(schedule!.daysOfMonth).toBeNull();
    expect(schedule!.daysOfWeek).toBeNull();
  });
});

describe("nextCronFireAfter", () => {
  it("finds the first fire strictly after the reference time", () => {
    expect(
      nextCronFireAfter("0 0 9 * * *", new Date("2026-08-18T07:00:00.000Z"))
    ).toEqual(new Date("2026-08-18T09:00:00.000Z"));
    // Exactly on a fire: the next one is the following day.
    expect(
      nextCronFireAfter("0 0 9 * * *", new Date("2026-08-18T09:00:00.000Z"))
    ).toEqual(new Date("2026-08-19T09:00:00.000Z"));
  });

  it("skips the weekend for a weekdays-only schedule", () => {
    // Friday 09:00:05 -> the next weekday fire is Monday.
    expect(
      nextCronFireAfter("0 0 9 * * 1-5", new Date("2026-08-21T09:00:05.000Z"))
    ).toEqual(new Date("2026-08-24T09:00:00.000Z"));
  });

  it("returns null for an invalid expression instead of looping", () => {
    expect(
      nextCronFireAfter("0 60 9 * * *", new Date("2026-08-18T07:00:00.000Z"))
    ).toBeNull();
    expect(
      nextCronFireAfter("0 0 9 31 2 *", new Date("2026-08-18T07:00:00.000Z"))
    ).toBeNull(); // February 31 never fires
  });
});

describe("nextCronFireAfterInTimezone", () => {
  const NY = "America/New_York";

  it("fires at the same local time in a fixed-offset zone", () => {
    // 09:00 in Tokyo is 00:00 UTC.
    expect(
      nextCronFireAfterInTimezone(
        "0 0 9 * * *",
        new Date("2026-08-17T23:00:00.000Z"),
        "Asia/Tokyo"
      )
    ).toEqual(new Date("2026-08-18T00:00:00.000Z"));
  });

  it("keeps 09:00 local across the spring DST transition", () => {
    // Saturday 2026-03-07 09:00 EST is the last pre-transition fire; the
    // next day clocks jump, so Sunday 09:00 is EDT = 13:00 UTC, not 14:00.
    expect(
      nextCronFireAfterInTimezone(
        "0 0 9 * * *",
        new Date("2026-03-07T14:00:00.000Z"),
        NY
      )
    ).toEqual(new Date("2026-03-08T13:00:00.000Z"));
  });

  it("keeps 09:00 local across the autumn DST transition", () => {
    expect(
      nextCronFireAfterInTimezone(
        "0 0 9 * * *",
        new Date("2026-10-31T13:00:00.000Z"),
        NY
      )
    ).toEqual(new Date("2026-11-01T14:00:00.000Z")); // 09:00 EST after fall-back
  });

  it("skips a fire that falls in the spring-forward gap instead of firing late", () => {
    // 02:30 does not exist in New York on 2026-03-08; the next 02:30 is
    // Monday 2026-03-09 EDT = 06:30 UTC.
    expect(
      nextCronFireAfterInTimezone(
        "0 30 2 * * *",
        new Date("2026-03-07T12:00:00.000Z"),
        NY
      )
    ).toEqual(new Date("2026-03-09T06:30:00.000Z"));
  });

  it("fires an ambiguous fall-back time at its first occurrence", () => {
    // 01:30 happens twice on 2026-11-01 in New York; the first is EDT.
    expect(
      nextCronFireAfterInTimezone(
        "0 30 1 * * *",
        new Date("2026-10-31T12:00:00.000Z"),
        NY
      )
    ).toEqual(new Date("2026-11-01T05:30:00.000Z"));
  });

  it("fires a Berlin fall-back time at its first (CEST) occurrence", () => {
    // 02:30 happens twice on 2026-10-25 in Berlin; the first is CEST
    // (UTC+2) = 00:30Z. A single-offset guess can converge to the second
    // occurrence (01:30Z) depending on which regime the guess starts in.
    expect(
      nextCronFireAfterInTimezone(
        "0 30 2 * * *",
        new Date("2026-10-24T12:00:00.000Z"),
        "Europe/Berlin"
      )
    ).toEqual(new Date("2026-10-25T00:30:00.000Z"));
  });

  it("fires a Sydney fall-back time at its first (AEDT) occurrence", () => {
    // DST ends 2026-04-05 in Sydney; 02:30 happens twice, first at
    // UTC+11 = 2026-04-04T15:30Z.
    expect(
      nextCronFireAfterInTimezone(
        "0 30 2 * * *",
        new Date("2026-04-04T00:00:00.000Z"),
        "Australia/Sydney"
      )
    ).toEqual(new Date("2026-04-04T15:30:00.000Z"));
  });

  it("finds the next minute for a per-minute schedule late in the local day", () => {
    // 23:59:30 JST on 2026-08-17: the elapsed-candidate shortcut must not
    // skip the coming midnight minute.
    expect(
      nextCronFireAfterInTimezone(
        "0 * * * * *",
        new Date("2026-08-17T14:59:30.000Z"),
        "Asia/Tokyo"
      )
    ).toEqual(new Date("2026-08-17T15:00:00.000Z"));
    // Mid-afternoon (14:00:30 JST): next fire is 14:01 JST.
    expect(
      nextCronFireAfterInTimezone(
        "0 * * * * *",
        new Date("2026-08-17T05:00:30.000Z"),
        "Asia/Tokyo"
      )
    ).toEqual(new Date("2026-08-17T05:01:00.000Z"));
  });

  it("matches weekdays in the zone's calendar, not UTC's", () => {
    // Monday 09:00 in Tokyo is Sunday 00:00 UTC.
    expect(
      nextCronFireAfterInTimezone(
        "0 0 9 * * 1",
        new Date("2026-08-16T12:00:00.000Z"),
        "Asia/Tokyo"
      )
    ).toEqual(new Date("2026-08-17T00:00:00.000Z"));
  });

  it("treats UTC as the plain UTC reading", () => {
    const after = new Date("2026-08-18T08:00:00.000Z");
    expect(nextCronFireAfterInTimezone("0 0 9 * * 1-5", after, "UTC")).toEqual(
      nextCronFireAfter("0 0 9 * * 1-5", after)
    );
  });

  it("returns null for an unknown timezone rather than guessing UTC", () => {
    expect(
      nextCronFireAfterInTimezone(
        "0 0 9 * * *",
        new Date("2026-08-18T08:00:00.000Z"),
        "Not/A_Zone"
      )
    ).toBeNull();
  });
});

describe("zonedWallTimeToUtcMs", () => {
  it("converts a wall time to its UTC instant in both DST seasons", () => {
    expect(
      zonedWallTimeToUtcMs(
        { year: 2026, month: 1, day: 15, hour: 9, minute: 0 },
        "America/New_York"
      )
    ).toBe(Date.UTC(2026, 0, 15, 14, 0));
    expect(
      zonedWallTimeToUtcMs(
        { year: 2026, month: 7, day: 15, hour: 9, minute: 0 },
        "America/New_York"
      )
    ).toBe(Date.UTC(2026, 6, 15, 13, 0));
  });

  it("returns null inside the spring-forward gap", () => {
    expect(
      zonedWallTimeToUtcMs(
        { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
        "America/New_York"
      )
    ).toBeNull();
  });

  it("returns the earliest instant for an ambiguous Berlin wall time", () => {
    expect(
      zonedWallTimeToUtcMs(
        { year: 2026, month: 10, day: 25, hour: 2, minute: 30 },
        "Europe/Berlin"
      )
    ).toBe(Date.UTC(2026, 9, 25, 0, 30));
  });

  it("returns null for a Berlin spring-forward gap time", () => {
    // 02:30 does not exist on 2026-03-29 in Berlin (02:00 -> 03:00).
    expect(
      zonedWallTimeToUtcMs(
        { year: 2026, month: 3, day: 29, hour: 2, minute: 30 },
        "Europe/Berlin"
      )
    ).toBeNull();
  });
});
