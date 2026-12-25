/**
 * The schedule form model shared by the browser editor and the server API:
 * how a frequency + time of day + weekdays become a cron expression, and how
 * a stored expression reads back into form values. Keeping both directions
 * in one pure module is what stops the editor and the scheduler drifting
 * apart on what "weekdays at 09:30 in Asia/Tokyo" means.
 *
 * Semantics: a schedule stored with the wall-clock marker (see below) reads
 * its cron fields as local time in `scheduleTimezone`. Rows created before
 * that marker existed store UTC fields with the timezone kept only as a
 * label; `deriveScheduleForm` converts those to the local time they
 * currently fire at, so an edit preserves the fire time the user already
 * experiences instead of silently shifting it.
 */
import {
  cronFieldValues,
  isValidCron,
  isValidTimezone,
  parseCron,
  splitCronFields,
  utcToZonedParts,
} from "./cronSchedule";

export const AUTOMATION_FREQUENCIES = [
  "hourly",
  "daily",
  "weekdays",
  "weekly",
  "custom",
] as const;
export type AutomationFrequency = (typeof AUTOMATION_FREQUENCIES)[number];

/** The `definition.scheduleSemantics` value marking wall-clock schedules. */
export const WALL_CLOCK_SCHEDULE_SEMANTICS = "wall-clock";

/** True for a definition object carrying the wall-clock schedule marker. */
export function isWallClockSchedule(definition: unknown): boolean {
  return (
    !!definition &&
    typeof definition === "object" &&
    !Array.isArray(definition) &&
    (definition as { scheduleSemantics?: unknown }).scheduleSemantics ===
      WALL_CLOCK_SCHEDULE_SEMANTICS
  );
}

/** A copy of `definition` stamped so the scheduler reads its cron as wall-clock. */
export function withWallClockSchedule(
  definition: Record<string, unknown>
): Record<string, unknown> {
  return { ...definition, scheduleSemantics: WALL_CLOCK_SCHEDULE_SEMANTICS };
}

/** "09:30" → { hour: 9, minute: 30 }, or null for anything else. */
export function parseTimeOfDay(
  time: string
): { hour: number; minute: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function formatTimeOfDay(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** Deduped, ascending weekday numbers (0 = Sunday), or null when invalid. */
export function normalizeWeekdays(weekdays: unknown): number[] | null {
  if (!Array.isArray(weekdays) || weekdays.length === 0) return null;
  const seen = new Set<number>();
  for (const day of weekdays) {
    if (!Number.isInteger(day) || (day as number) < 0 || (day as number) > 6)
      return null;
    seen.add(day as number);
  }
  return Array.from(seen).sort((a, b) => a - b);
}

/**
 * The wall-clock cron expression for a structured schedule. Seconds are
 * always 0 (the scheduler's contract); an hourly schedule fires at the
 * chosen minute of every hour. Throws on a shape the form cannot produce -
 * callers validate user input first and surface their own message.
 */
export function buildScheduleCron(input: {
  frequency: AutomationFrequency;
  /** "HH:MM" 24-hour wall-clock time; its minute also applies when hourly. */
  time: string;
  /** Weekday numbers 0 (Sun) – 6 (Sat); required for weekly and custom. */
  weekdays?: number[];
}): string {
  const parsed = parseTimeOfDay(input.time);
  if (!parsed) throw new Error(`Invalid time of day: ${input.time}`);
  const { hour, minute } = parsed;
  switch (input.frequency) {
    case "hourly":
      return `0 ${minute} * * * *`;
    case "daily":
      return `0 ${minute} ${hour} * * *`;
    case "weekdays":
      return `0 ${minute} ${hour} * * 1-5`;
    case "weekly": {
      const days = normalizeWeekdays(input.weekdays ?? []);
      if (!days || days.length !== 1)
        throw new Error("A weekly schedule needs exactly one day.");
      return `0 ${minute} ${hour} * * ${days[0]}`;
    }
    case "custom": {
      const days = normalizeWeekdays(input.weekdays ?? []);
      if (!days) throw new Error("A custom schedule needs at least one day.");
      const dow = days.length === 7 ? "*" : days.join(",");
      return `0 ${minute} ${hour} * * ${dow}`;
    }
  }
}

export type ScheduleForm = {
  frequency: AutomationFrequency;
  /** "HH:MM" wall-clock time. For hourly schedules this is "00:MM". */
  time: string;
  /** Weekday numbers the form should show selected (0 = Sunday). */
  weekdays: number[];
  /**
   * The stored expression when it does not fit the preset shapes (a
   * day-of-month restriction, several hours, …). The editor then offers
   * the raw cron instead of controls that would silently lose the parts
   * they cannot represent.
   */
  customCron: string | null;
  /** True when `customCron` is set and the preset controls do not apply. */
  advanced: boolean;
  /** True when the stored row predates wall-clock schedules (UTC fields). */
  legacy: boolean;
};

const FULL_DAYS_OF_MONTH = 31;
const FULL_MONTHS = 12;
const DAY_MS = 86_400_000;

/**
 * Converts a legacy UTC field reading into the wall-clock reading in
 * `timezone` at `referenceDate`'s DST offset, so a January/winter conversion
 * matches what the user currently experiences. Each (day, hour, minute)
 * combination converts independently - near midnight the weekday shifts.
 */
function convertUtcFieldsToWallClock(
  minutes: number[],
  hours: number[],
  daysOfWeek: number[],
  timezone: string,
  referenceDate: Date
): { minutes: number[]; hours: number[]; daysOfWeek: number[] } {
  const wallMinutes = new Set<number>();
  const wallHours = new Set<number>();
  const wallDays = new Set<number>();
  // Anchor on the Sunday of the reference week, in UTC.
  const refSunday = Date.UTC(
    referenceDate.getUTCFullYear(),
    referenceDate.getUTCMonth(),
    referenceDate.getUTCDate() - referenceDate.getUTCDay()
  );
  for (const dow of daysOfWeek) {
    for (const hour of hours) {
      for (const minute of minutes) {
        const instant = new Date(
          refSunday + dow * DAY_MS + hour * 3_600_000 + minute * 60_000
        );
        const wall = utcToZonedParts(instant, timezone);
        if (!wall) return { minutes, hours, daysOfWeek };
        wallMinutes.add(wall.minute);
        wallHours.add(wall.hour);
        wallDays.add(wall.weekday);
      }
    }
  }
  const sorted = (set: Set<number>) => Array.from(set).sort((a, b) => a - b);
  return {
    minutes: sorted(wallMinutes),
    hours: sorted(wallHours),
    daysOfWeek: sorted(wallDays),
  };
}

/**
 * Reads a stored schedule back into form values. Legacy (UTC) rows convert
 * to their current local wall time in `scheduleTimezone`; expressions the
 * presets cannot represent come back as `advanced` with the raw cron kept
 * verbatim, so saving an unrelated field never rewrites them.
 */
export function deriveScheduleForm(input: {
  scheduleCron: string;
  scheduleTimezone?: string | null;
  definition?: unknown;
  /** DST season used for legacy conversion; defaults to now. */
  referenceDate?: Date;
}): ScheduleForm {
  const legacy = !isWallClockSchedule(input.definition);
  const fallback: ScheduleForm = {
    frequency: "custom",
    time: "09:00",
    weekdays: [1],
    customCron: input.scheduleCron,
    advanced: true,
    legacy,
  };
  const fields = splitCronFields(input.scheduleCron);
  if (!fields || !isValidCron(input.scheduleCron)) return fallback;
  const [, minuteField, hourField, domField, monthField, dowField] = fields;
  let minutes = cronFieldValues(minuteField, 0, 59);
  let hours = cronFieldValues(hourField, 0, 23);
  const daysOfMonth = cronFieldValues(domField, 1, 31);
  const months = cronFieldValues(monthField, 1, 12);
  let daysOfWeek = cronFieldValues(dowField, 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek)
    return fallback;

  const timezone = input.scheduleTimezone ?? "UTC";
  // A legacy row whose stored zone label is unusable cannot be converted
  // honestly; hand it back as advanced so the editor shows the raw cron
  // instead of a guessed local time.
  if (legacy && !isValidTimezone(timezone)) return fallback;
  if (legacy && timezone !== "UTC") {
    ({ minutes, hours, daysOfWeek } = convertUtcFieldsToWallClock(
      minutes,
      hours,
      daysOfWeek,
      timezone,
      input.referenceDate ?? new Date()
    ));
  }

  // Two restrictions the value counts alone cannot see:
  //  - Hourly with a weekday restriction (`0 0 * * * 1-5`): the hourly
  //    preset rebuilds as every-hour-every-day and would add weekend runs.
  //  - A restricted day-of-month together with a restricted day-of-week
  //    (`0 0 9 1-31 * 1`): the evaluator's DOM-or-DOW rule fires on either,
  //    so this is daily, not the weekly the counts suggest. parseCron
  //    keeps a restricted field non-null even when it expands to every
  //    value, which is exactly the distinction needed here. (After a
  //    legacy conversion a full weekday set matches every day under the
  //    AND reading too, so it does not count as restricted.)
  const parsed = parseCron(input.scheduleCron);
  const domRestricted = parsed !== null && parsed.daysOfMonth !== null;
  const dowRestricted =
    parsed !== null && parsed.daysOfWeek !== null && daysOfWeek.length < 7;
  const advanced =
    daysOfMonth.length !== FULL_DAYS_OF_MONTH ||
    months.length !== FULL_MONTHS ||
    hours.length > 24 ||
    minutes.length !== 1 ||
    (hours.length !== 24 && hours.length !== 1) ||
    (hours.length === 24 && daysOfWeek.length !== 7) ||
    (domRestricted && dowRestricted);
  if (advanced) {
    return {
      ...fallback,
      time:
        hours.length === 1 && minutes.length === 1
          ? formatTimeOfDay(hours[0], minutes[0])
          : "09:00",
      weekdays: daysOfWeek.length ? daysOfWeek : [1],
    };
  }
  if (hours.length === 24) {
    return {
      frequency: "hourly",
      time: formatTimeOfDay(0, minutes[0]),
      weekdays: [1],
      customCron: null,
      advanced: false,
      legacy,
    };
  }
  const time = formatTimeOfDay(hours[0], minutes[0]);
  const isEveryDay = daysOfWeek.length === 7;
  const isWeekdays =
    daysOfWeek.length === 5 && daysOfWeek.every(day => day >= 1 && day <= 5);
  if (isEveryDay)
    return {
      frequency: "daily",
      time,
      weekdays: [1, 2, 3, 4, 5],
      customCron: null,
      advanced: false,
      legacy,
    };
  if (isWeekdays)
    return {
      frequency: "weekdays",
      time,
      weekdays: daysOfWeek,
      customCron: null,
      advanced: false,
      legacy,
    };
  if (daysOfWeek.length === 1)
    return {
      frequency: "weekly",
      time,
      weekdays: daysOfWeek,
      customCron: null,
      advanced: false,
      legacy,
    };
  return {
    frequency: "custom",
    time,
    weekdays: daysOfWeek,
    customCron: null,
    advanced: false,
    legacy,
  };
}

/** A short curated fallback for runtimes without `Intl.supportedValuesOf`. */
const FALLBACK_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Europe/Moscow",
  "Africa/Cairo",
  "Asia/Dubai",
  "Asia/Karachi",
  "Asia/Kolkata",
  "Asia/Dhaka",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Pacific/Auckland",
];

/**
 * Every IANA timezone this runtime knows, with `preferred` zones (the
 * browser's own and the value being edited) guaranteed present and first,
 * then the rest alphabetically.
 */
export function listTimezones(preferred: string[] = []): string[] {
  let all: string[] = FALLBACK_TIMEZONES;
  try {
    const supported = (
      Intl as unknown as {
        supportedValuesOf?: (key: string) => string[];
      }
    ).supportedValuesOf?.("timeZone");
    if (supported && supported.length > 0) all = supported;
  } catch {
    /* keep the fallback list */
  }
  const front = Array.from(
    new Set(preferred.filter(zone => !!zone && isValidTimezone(zone)))
  );
  const rest = all
    .filter(zone => !front.includes(zone))
    .sort((a, b) => a.localeCompare(b));
  return Array.from(new Set([...front, ...rest]));
}

/** The runtime's own resolved timezone, or "UTC" when it has none. */
export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
