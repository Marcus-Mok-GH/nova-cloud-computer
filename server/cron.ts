/**
 * Minimal 6-field cron evaluation for Nova's built-in scheduler.
 *
 * Nova schedules automations with `second minute hour day-of-month month
 * day-of-week` in UTC, and the automation planner guarantees the seconds
 * field is `0` (see `server/automationPlanner.ts`). That constraint is what
 * makes a small, dependency-free evaluator viable: every fire lands on a
 * minute boundary, so the search can step day by day (up to MAX_SEARCH_DAYS)
 * and only walk hours and minutes on days whose date fields match.
 *
 * Supported field syntax is exactly what the planner can emit and the
 * scheduler validates: `*`, a single value, a range `a-b`, a step (star
 * slash n), and comma-separated lists of those. Day-of-week accepts 0-7
 * with both 0 and 7 meaning Sunday.
 */

type CronField = {
  values: Set<number>;
  /** False for a plain star or star with step 1 - the field imposes no restriction. */
  restricted: boolean;
};

export type CronSchedule = {
  minutes: Set<number>;
  hours: Set<number>;
  /** Null when the field is `*`, meaning "every day of the month". */
  daysOfMonth: Set<number> | null;
  months: Set<number>;
  /** Null when the field is `*`, meaning "every day of the week". */
  daysOfWeek: Set<number> | null;
};

const FIELD_PATTERN = /^[0-9*,\-/]+$/;

function parseField(
  field: string,
  min: number,
  max: number
): CronField | null {
  if (!field || field.length > 32 || !FIELD_PATTERN.test(field)) return null;
  const values = new Set<number>();
  let restricted = false;
  for (const part of field.split(",")) {
    if (!part) return null;
    const slash = part.indexOf("/");
    const range = slash === -1 ? part : part.slice(0, slash);
    if (!range) return null;
    const step = slash === -1 ? 1 : Number(part.slice(slash + 1));
    if (slash !== -1 && (!Number.isInteger(step) || step <= 0)) return null;
    let low: number;
    let high: number;
    if (range === "*") {
      low = min;
      high = max;
    } else if (range.includes("-")) {
      // Both ends must be plain digits: "-5", "5-", and "1-5-9" are
      // malformed fields, and Number("") would silently read as 0.
      const [rawLow, rawHigh, ...extra] = range.split("-");
      if (extra.length > 0 || !/^\d+$/.test(rawLow ?? "") || !/^\d+$/.test(rawHigh ?? "")) return null;
      low = Number(rawLow);
      high = Number(rawHigh);
      if (!Number.isInteger(low) || !Number.isInteger(high)) return null;
    } else {
      low = Number(range);
      high = low;
      if (!Number.isInteger(low)) return null;
      // A bare value with a step (0/15) starts at that value and steps to
      // the field maximum, like standard cron: 0/15 in minutes is
      // 0,15,30,45 - not just minute 0, which would silently turn a
      // every-15-minutes schedule into an hourly one.
      if (slash !== -1) high = max;
    }
    if (low < min || high > max || low > high) return null;
    if (range !== "*" || step !== 1) restricted = true;
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return values.size ? { values, restricted } : null;
}

/**
 * Parses a 6-field cron expression into a schedule, or null when the shape is
 * not one Nova accepts. Seconds must be exactly `0` (the planner's contract),
 * because the evaluator walks minute boundaries.
 */
export function parseCron(cron: string): CronSchedule | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 6) return null;
  const seconds = parseField(fields[0], 0, 59);
  if (!seconds || seconds.values.size !== 1 || !seconds.values.has(0)) {
    return null;
  }
  const minutes = parseField(fields[1], 0, 59);
  const hours = parseField(fields[2], 0, 23);
  const daysOfMonth = parseField(fields[3], 1, 31);
  const months = parseField(fields[4], 1, 12);
  const daysOfWeek = parseField(fields[5], 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) {
    return null;
  }
  if (daysOfWeek.values.has(7)) {
    daysOfWeek.values.delete(7);
    daysOfWeek.values.add(0);
  }
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.restricted ? daysOfMonth.values : null,
    months: months.values,
    daysOfWeek: daysOfWeek.restricted ? daysOfWeek.values : null,
  };
}

const DAY_MS = 86_400_000;
/**
 * ~5 years of days. Wide enough for a leap-day schedule (`0 0 9 29 2 *`),
 * whose next fire can be up to four years away, while staying cheap: the
 * search steps day by day and only walks hours/minutes on matching days.
 */
const MAX_SEARCH_DAYS = 1830;

function dayMatches(schedule: CronSchedule, dayStartMs: number): boolean {
  const date = new Date(dayStartMs);
  if (!schedule.months.has(date.getUTCMonth() + 1)) return false;
  const dayOfMonth = date.getUTCDate();
  const dayOfWeek = date.getUTCDay();
  const monthDayMatches = schedule.daysOfMonth?.has(dayOfMonth) ?? true;
  const weekDayMatches = schedule.daysOfWeek?.has(dayOfWeek) ?? true;
  // Standard cron semantics: when both day fields are restricted, either one
  // matching is enough; otherwise both restrictions must hold.
  if (schedule.daysOfMonth && schedule.daysOfWeek) {
    return monthDayMatches || weekDayMatches;
  }
  return monthDayMatches && weekDayMatches;
}

/**
 * The first fire strictly after the minute boundary containing `after`, or
 * null when the expression is invalid or has no fire within the search cap.
 * Day-stepping (not minute-stepping) is what lets a valid leap-day schedule
 * resolve a fire years out instead of returning null forever.
 */
export function nextCronFireAfter(cron: string, after: Date): Date | null {
  const schedule = parseCron(cron);
  if (!schedule) return null;
  const firstMinute =
    Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const startOfDay = Math.floor(firstMinute / DAY_MS) * DAY_MS;
  const hours = Array.from(schedule.hours).sort((a, b) => a - b);
  const minutes = Array.from(schedule.minutes).sort((a, b) => a - b);
  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset += 1) {
    const dayStart = startOfDay + dayOffset * DAY_MS;
    if (!dayMatches(schedule, dayStart)) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = dayStart + hour * 3_600_000 + minute * 60_000;
        // The first day is partial: only fires at/after the threshold count.
        // Later days always sit after it.
        if (candidate >= firstMinute) return new Date(candidate);
      }
    }
  }
  return null;
}

/** True when `cron` is a schedule Nova's evaluator can run. */
export function isValidCron(cron: string): boolean {
  return parseCron(cron) !== null;
}
