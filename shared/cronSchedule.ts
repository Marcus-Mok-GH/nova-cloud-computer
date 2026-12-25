/**
 * Minimal 6-field cron evaluation for Nova's built-in scheduler.
 *
 * Nova schedules automations with `second minute hour day-of-month month
 * day-of-week`, and the automation planner guarantees the seconds field is
 * `0`. That constraint is what makes a small, dependency-free evaluator
 * viable: every fire lands on a minute boundary, so the search can step day
 * by day (up to MAX_SEARCH_DAYS) and only walk hours and minutes on days
 * whose date fields match.
 *
 * Supported field syntax is exactly what the planner can emit and the
 * scheduler validates: `*`, a single value, a range `a-b`, a step (star
 * slash n), and comma-separated lists of those. Day-of-week accepts 0-7
 * with both 0 and 7 meaning Sunday.
 *
 * This module lives in `shared/` because the browser editor must agree with
 * the server scheduler on what is a valid expression and (for its preview)
 * when it fires next. `server/cron.ts` re-exports everything here.
 *
 * Two readings of the same expression exist:
 *  - UTC (legacy): the fields are UTC values, evaluated directly. Rows
 *    created before timezone-aware schedules keep this reading.
 *  - Wall-clock in an IANA timezone: the fields are local wall-clock values
 *    in that zone, so "09:00 in America/New_York" stays at 09:00 across
 *    daylight-saving changes. A local time that falls in a spring-forward
 *    gap does not fire that day; an ambiguous fall-back time fires at its
 *    first occurrence.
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

function parseField(field: string, min: number, max: number): CronField | null {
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
      if (
        extra.length > 0 ||
        !/^\d+$/.test(rawLow ?? "") ||
        !/^\d+$/.test(rawHigh ?? "")
      )
        return null;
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

/** The six raw fields of an expression, or null when it is not six fields. */
export function splitCronFields(cron: string): string[] | null {
  const fields = cron.trim().split(/\s+/).filter(Boolean);
  return fields.length === 6 ? fields : null;
}

/**
 * The sorted values one cron field expands to (day-of-week 7 folds into
 * Sunday 0, matching `parseCron`), or null when the field is malformed.
 * The schedule editor uses this to read a stored expression back into form
 * controls without re-implementing field syntax.
 */
export function cronFieldValues(
  field: string,
  min: number,
  max: number
): number[] | null {
  const parsed = parseField(field, min, max);
  if (!parsed) return null;
  const values = parsed.values;
  if (min === 0 && max === 7 && values.has(7)) {
    values.delete(7);
    values.add(0);
  }
  return Array.from(values).sort((a, b) => a - b);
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
  const firstMinute = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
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

/**
 * One formatter per zone, reused for every conversion. The scheduler runs
 * on a 30-second tick and a per-minute schedule asks for the next fire many
 * times a day; constructing an `Intl.DateTimeFormat` per call dominates
 * that cost. Invalid zones throw on construction and are never cached.
 */
const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timezone: string): Intl.DateTimeFormat {
  const cached = zonedFormatters.get(timezone);
  if (cached) return cached;
  const created = Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  zonedFormatters.set(timezone, created);
  return created;
}

/** True when `timezone` is an IANA zone name this runtime can format dates in. */
export function isValidTimezone(timezone: string): boolean {
  if (!timezone) return false;
  try {
    zonedFormatter(timezone);
    return true;
  } catch {
    return false;
  }
}

export type ZonedDateTimeParts = {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday, for the zoned calendar date. */
  weekday: number;
};

/** The wall-clock parts of `date` in `timezone`, or null for an unknown zone. */
export function utcToZonedParts(
  date: Date,
  timezone: string
): ZonedDateTimeParts | null {
  if (!isValidTimezone(timezone)) return null;
  const parts = zonedFormatter(timezone).formatToParts(date);
  const values = new Map(parts.map(part => [part.type, Number(part.value)]));
  const year = values.get("year") ?? NaN;
  const month = values.get("month") ?? NaN;
  const day = values.get("day") ?? NaN;
  if (!Number.isFinite(year + month + day)) return null;
  return {
    year,
    month,
    day,
    // h23 can render midnight as hour 24 in some runtimes; normalize.
    hour: (values.get("hour") ?? 0) % 24,
    minute: values.get("minute") ?? 0,
    second: values.get("second") ?? 0,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** The zone's UTC offset (wall-clock minus UTC) in ms at the given instant. */
function timezoneOffsetMsAt(date: Date, timezone: string): number | null {
  const parts = utcToZonedParts(date, timezone);
  if (!parts) return null;
  const wallAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  // Truncate to whole seconds: the parts carry no sub-second precision, and
  // the input's milliseconds must not leak phantom offsets.
  return wallAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

export type WallClockTime = {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
};

/**
 * The UTC instant (epoch ms) at which `timezone` reads the given wall-clock
 * time. Returns null when that wall time does not exist (it falls in a
 * daylight-saving spring-forward gap) - the caller skips that occurrence
 * rather than firing at a different local time than the one requested.
 * For an ambiguous fall-back time the first occurrence is returned. That
 * takes trying every offset the zone uses around the requested time: the
 * first guess can land on the winter side of the transition and converge
 * to the second occurrence (e.g. Berlin 02:30 on fall-back day), so both
 * neighboring offsets are probed (±2 days covers any transition regime)
 * and the earliest instant that round-trips to the requested wall time
 * wins.
 */
export function zonedWallTimeToUtcMs(
  wall: WallClockTime,
  timezone: string
): number | null {
  if (!isValidTimezone(timezone)) return null;
  const wallAsUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute
  );
  const offsets = new Set<number>();
  for (const probeMs of [wallAsUtc - 172_800_000, wallAsUtc, wallAsUtc + 172_800_000]) {
    const offset = timezoneOffsetMsAt(new Date(probeMs), timezone);
    if (offset !== null) offsets.add(offset);
  }
  // The iterated guess contributes its regime's offset as well.
  let guess = wallAsUtc;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const offset = timezoneOffsetMsAt(new Date(guess), timezone);
    if (offset === null) break;
    offsets.add(offset);
    const refined = wallAsUtc - offset;
    if (refined === guess) break;
    guess = refined;
  }
  let earliest: number | null = null;
  for (const offset of Array.from(offsets)) {
    const candidate = wallAsUtc - offset;
    const roundTrip = utcToZonedParts(new Date(candidate), timezone);
    if (
      roundTrip &&
      roundTrip.year === wall.year &&
      roundTrip.month === wall.month &&
      roundTrip.day === wall.day &&
      roundTrip.hour === wall.hour &&
      roundTrip.minute === wall.minute &&
      (earliest === null || candidate < earliest)
    ) {
      earliest = candidate;
    }
  }
  return earliest;
}

/** Day matching for a zoned calendar date, mirroring `dayMatches`. */
function zonedDayMatches(
  schedule: CronSchedule,
  year: number,
  month: number,
  day: number
): boolean {
  if (!schedule.months.has(month)) return false;
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const monthDayMatches = schedule.daysOfMonth?.has(day) ?? true;
  const weekDayMatches = schedule.daysOfWeek?.has(weekday) ?? true;
  if (schedule.daysOfMonth && schedule.daysOfWeek) {
    return monthDayMatches || weekDayMatches;
  }
  return monthDayMatches && weekDayMatches;
}

/**
 * The cron expression read as wall-clock time in `timezone`: the next fire
 * whose local reading matches the fields. The search walks zoned calendar
 * days from the day containing `after`, converting each candidate wall time
 * to its UTC instant. Null when the expression or zone is invalid, or no
 * fire exists within the search cap.
 */
export function nextCronFireAfterInTimezone(
  cron: string,
  after: Date,
  timezone: string
): Date | null {
  const schedule = parseCron(cron);
  if (!schedule) return null;
  if (timezone === "UTC") return nextCronFireAfter(cron, after);
  const start = utcToZonedParts(after, timezone);
  if (!start) return null;
  const firstMinute = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const hours = Array.from(schedule.hours).sort((a, b) => a - b);
  const minutes = Array.from(schedule.minutes).sort((a, b) => a - b);
  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset += 1) {
    const date = new Date(
      Date.UTC(start.year, start.month - 1, start.day + dayOffset)
    );
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!zonedDayMatches(schedule, year, month, day)) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        // On the starting day, wall times at or before the reference's own
        // clock reading are already elapsed — the earliest instant reading
        // them precedes `firstMinute` (fall-back included) — so skip the
        // conversion. A per-minute schedule late in the day would otherwise
        // convert ~1,440 elapsed candidates on every scheduler poll.
        if (
          dayOffset === 0 &&
          (hour < start.hour ||
            (hour === start.hour && minute <= start.minute))
        ) {
          continue;
        }
        const candidate = zonedWallTimeToUtcMs(
          { year, month, day, hour, minute },
          timezone
        );
        if (candidate === null) continue; // spring-forward gap: no fire today
        if (candidate >= firstMinute) return new Date(candidate);
      }
    }
  }
  return null;
}
