import { describe, expect, it } from "vitest";
import { isValidCron, nextCronFireAfter, parseCron } from "./cron";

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
    expect(nextCronFireAfter("0 0/15 * * * *", new Date("2026-08-18T08:07:00.000Z"))).toEqual(
      new Date("2026-08-18T08:15:00.000Z")
    );
    expect(nextCronFireAfter("0 0/15 * * * *", new Date("2026-08-18T08:46:00.000Z"))).toEqual(
      new Date("2026-08-18T09:00:00.000Z")
    );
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
