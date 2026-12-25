import { describe, expect, it } from "vitest";
import {
  buildScheduleCron,
  deriveScheduleForm,
  isWallClockSchedule,
  normalizeWeekdays,
  parseTimeOfDay,
  withWallClockSchedule,
} from "./automationSchedule";

describe("buildScheduleCron", () => {
  it("builds each preset as wall-clock fields", () => {
    expect(buildScheduleCron({ frequency: "hourly", time: "00:30" })).toBe(
      "0 30 * * * *"
    );
    expect(buildScheduleCron({ frequency: "daily", time: "09:30" })).toBe(
      "0 30 9 * * *"
    );
    expect(buildScheduleCron({ frequency: "weekdays", time: "08:00" })).toBe(
      "0 0 8 * * 1-5"
    );
    expect(
      buildScheduleCron({ frequency: "weekly", time: "17:00", weekdays: [5] })
    ).toBe("0 0 17 * * 5");
    expect(
      buildScheduleCron({ frequency: "weekly", time: "17:00", weekdays: [0] })
    ).toBe("0 0 17 * * 0");
  });

  it("builds custom schedules from a weekday set, deduped and ordered", () => {
    expect(
      buildScheduleCron({
        frequency: "custom",
        time: "07:15",
        weekdays: [3, 1, 1],
      })
    ).toBe("0 15 7 * * 1,3");
    expect(
      buildScheduleCron({
        frequency: "custom",
        time: "07:15",
        weekdays: [0, 1, 2, 3, 4, 5, 6],
      })
    ).toBe("0 15 7 * * *");
  });

  it("rejects shapes the form cannot schedule instead of guessing", () => {
    expect(() =>
      buildScheduleCron({ frequency: "daily", time: "9am" })
    ).toThrow();
    expect(() =>
      buildScheduleCron({ frequency: "daily", time: "24:00" })
    ).toThrow();
    expect(() =>
      buildScheduleCron({
        frequency: "weekly",
        time: "09:00",
        weekdays: [1, 2],
      })
    ).toThrow();
    expect(() =>
      buildScheduleCron({ frequency: "custom", time: "09:00", weekdays: [] })
    ).toThrow();
    expect(() =>
      buildScheduleCron({ frequency: "custom", time: "09:00", weekdays: [7] })
    ).toThrow();
  });
});

describe("parseTimeOfDay / normalizeWeekdays", () => {
  it("parses strict HH:MM and rejects looser spellings", () => {
    expect(parseTimeOfDay("09:30")).toEqual({ hour: 9, minute: 30 });
    expect(parseTimeOfDay("9:30")).toBeNull();
    expect(parseTimeOfDay("09:60")).toBeNull();
    expect(parseTimeOfDay("")).toBeNull();
  });

  it("normalizes weekday lists and rejects out-of-range input", () => {
    expect(normalizeWeekdays([5, 1, 5])).toEqual([1, 5]);
    expect(normalizeWeekdays([])).toBeNull();
    expect(normalizeWeekdays([1.5])).toBeNull();
    expect(normalizeWeekdays("1")).toBeNull();
    expect(normalizeWeekdays(undefined)).toBeNull();
  });
});

describe("wall-clock marker", () => {
  it("reads the marker out of a definition and stamps a copy", () => {
    const definition = { intent: "report" };
    expect(isWallClockSchedule(definition)).toBe(false);
    expect(isWallClockSchedule(withWallClockSchedule(definition))).toBe(true);
    expect(definition.scheduleSemantics).toBeUndefined();
    expect(isWallClockSchedule(null)).toBe(false);
    expect(isWallClockSchedule(["wall-clock"])).toBe(false);
  });
});

const wallClock = withWallClockSchedule({});

describe("deriveScheduleForm (wall-clock rows)", () => {
  it.each([
    ["0 30 * * * *", "hourly", "00:30"],
    ["0 30 9 * * *", "daily", "09:30"],
    ["0 0 8 * * 1-5", "weekdays", "08:00"],
    ["0 0 17 * * 5", "weekly", "17:00"],
    ["0 0 17 * * 7", "weekly", "17:00"], // 7 folds to Sunday
  ])("reads %s as %s at %s", (cron, frequency, time) => {
    const form = deriveScheduleForm({
      scheduleCron: cron,
      scheduleTimezone: "Asia/Tokyo",
      definition: wallClock,
    });
    expect(form.frequency).toBe(frequency);
    expect(form.time).toBe(time);
    expect(form.advanced).toBe(false);
    expect(form.legacy).toBe(false);
  });

  it("keeps Sunday as weekday 0 for a weekly schedule", () => {
    const form = deriveScheduleForm({
      scheduleCron: "0 0 17 * * 0",
      scheduleTimezone: "UTC",
      definition: wallClock,
    });
    expect(form.weekdays).toEqual([0]);
  });

  it("reads an arbitrary weekday set as custom, not as a preset", () => {
    const form = deriveScheduleForm({
      scheduleCron: "0 15 7 * * 1,3",
      scheduleTimezone: "UTC",
      definition: wallClock,
    });
    expect(form).toMatchObject({
      frequency: "custom",
      weekdays: [1, 3],
      advanced: false,
    });
  });

  it("marks a weekday-restricted hourly expression advanced instead of widening it to every day", () => {
    // The hourly preset rebuilds as every-hour-every-day; deriving it from
    // `0 0 * * * 1-5` would add weekend runs on the next save.
    const form = deriveScheduleForm({
      scheduleCron: "0 0 * * * 1-5",
      scheduleTimezone: "UTC",
      definition: wallClock,
    });
    expect(form.advanced).toBe(true);
    expect(form.customCron).toBe("0 0 * * * 1-5");
  });

  it("treats a full-range day-of-month plus restricted weekday as advanced, not weekly", () => {
    // Under the evaluator's DOM-or-DOW rule, `1-31` restricted plus `1`
    // restricted fires every day. Deriving weekly would rebuild to
    // Mondays only and silently drop six of seven fires.
    const form = deriveScheduleForm({
      scheduleCron: "0 0 9 1-31 * 1",
      scheduleTimezone: "UTC",
      definition: wallClock,
    });
    expect(form.advanced).toBe(true);
    expect(form.customCron).toBe("0 0 9 1-31 * 1");
  });

  it("still reads a full-range day-of-month with an unrestricted weekday as daily", () => {
    const form = deriveScheduleForm({
      scheduleCron: "0 0 9 1-31 * *",
      scheduleTimezone: "UTC",
      definition: wallClock,
    });
    expect(form).toMatchObject({ frequency: "daily", advanced: false });
  });

  it("marks expressions the presets cannot represent as advanced, cron kept verbatim", () => {
    for (const cron of [
      "0 0 9 1 * *",
      "0 0 9-17 * * *",
      "0 0,30 9 * * *",
      "0 0 9 * 6 *",
    ]) {
      const form = deriveScheduleForm({
        scheduleCron: cron,
        scheduleTimezone: "UTC",
        definition: wallClock,
      });
      expect(form.advanced, cron).toBe(true);
      expect(form.customCron).toBe(cron);
    }
  });

  it("falls back to advanced for an invalid expression rather than dropping it", () => {
    const form = deriveScheduleForm({
      scheduleCron: "not a cron",
      scheduleTimezone: "UTC",
      definition: wallClock,
    });
    expect(form).toMatchObject({ advanced: true, customCron: "not a cron" });
  });
});

describe("deriveScheduleForm (legacy UTC rows)", () => {
  const reference = new Date("2026-08-18T00:00:00.000Z");

  it("converts a UTC daily time to the equivalent Tokyo wall time", () => {
    // 00:00 UTC is 09:00 in Tokyo (no DST there, any season reads the same).
    const form = deriveScheduleForm({
      scheduleCron: "0 0 0 * * *",
      scheduleTimezone: "Asia/Tokyo",
      definition: {},
      referenceDate: reference,
    });
    expect(form).toMatchObject({
      frequency: "daily",
      time: "09:00",
      legacy: true,
    });
  });

  it("shifts the weekday when the conversion crosses midnight", () => {
    // Monday 20:00 UTC is Tuesday 05:00 in Tokyo.
    const form = deriveScheduleForm({
      scheduleCron: "0 0 20 * * 1",
      scheduleTimezone: "Asia/Tokyo",
      definition: {},
      referenceDate: reference,
    });
    expect(form).toMatchObject({
      frequency: "weekly",
      time: "05:00",
      weekdays: [2],
    });
  });

  it("converts a UTC weekdays range without inventing a weekend fire", () => {
    const form = deriveScheduleForm({
      scheduleCron: "0 0 0 * * 1-5",
      scheduleTimezone: "Asia/Tokyo",
      definition: {},
      referenceDate: reference,
    });
    expect(form).toMatchObject({ frequency: "weekdays", time: "09:00" });
  });

  it("uses the reference season's offset for DST zones", () => {
    // 14:00 UTC is 09:00 EST in January but 10:00 EDT in July; a conversion
    // anchored in August must show the time the user currently experiences.
    const august = deriveScheduleForm({
      scheduleCron: "0 0 14 * * *",
      scheduleTimezone: "America/New_York",
      definition: {},
      referenceDate: new Date("2026-08-18T00:00:00.000Z"),
    });
    const january = deriveScheduleForm({
      scheduleCron: "0 0 14 * * *",
      scheduleTimezone: "America/New_York",
      definition: {},
      referenceDate: new Date("2026-01-18T00:00:00.000Z"),
    });
    expect(august.time).toBe("10:00");
    expect(january.time).toBe("09:00");
  });

  it("keeps a legacy row with an unusable zone label in direct-cron mode", () => {
    const form = deriveScheduleForm({
      scheduleCron: "0 0 9 * * *",
      scheduleTimezone: "Not/A_Zone",
      definition: {},
      referenceDate: reference,
    });
    expect(form).toMatchObject({
      advanced: true,
      customCron: "0 0 9 * * *",
      legacy: true,
    });
  });

  it("never converts a wall-clock row, even in a DST zone", () => {
    const form = deriveScheduleForm({
      scheduleCron: "0 0 9 * * *",
      scheduleTimezone: "America/New_York",
      definition: wallClock,
      referenceDate: reference,
    });
    expect(form.time).toBe("09:00");
  });
});

describe("build → derive round trip", () => {
  it("reads back every preset it builds", () => {
    const cases = [
      { frequency: "hourly" as const, time: "00:45", weekdays: [1] },
      { frequency: "daily" as const, time: "06:05", weekdays: [1] },
      {
        frequency: "weekdays" as const,
        time: "18:30",
        weekdays: [1, 2, 3, 4, 5],
      },
      { frequency: "weekly" as const, time: "12:00", weekdays: [6] },
      { frequency: "custom" as const, time: "23:59", weekdays: [0, 3, 6] },
    ];
    for (const input of cases) {
      const cron = buildScheduleCron(input);
      const form = deriveScheduleForm({
        scheduleCron: cron,
        scheduleTimezone: "UTC",
        definition: wallClock,
      });
      expect(form.frequency, cron).toBe(input.frequency);
      expect(form.time, cron).toBe(input.time);
      if (input.frequency === "weekly" || input.frequency === "custom") {
        const expected = [...input.weekdays].sort((a, b) => a - b);
        expect(form.weekdays, cron).toEqual(expected);
      }
    }
  });
});
