/**
 * The user's own automations: the HTTP contract behind `/api/user-automations`
 * (plain Express routes, not tRPC) and the derivations the page renders - the
 * last run's runtime, how fresh a run is, the order rows appear in, and the
 * header counts.
 *
 * Every helper here is pure so the rules the page follows can be unit-tested
 * without a server or a browser.
 */
import type { TranslationKey } from "@/i18n";

export type UserAutomationFrequency =
  | "hourly"
  | "daily"
  | "weekdays"
  | "weekly"
  | "custom";

/**
 * What the last run left behind. The server keeps it inside the row's
 * `definition.runtime` JSON, next to the plan the automation was compiled from.
 */
export type AutomationRuntime = {
  /** The conversation the mission runs in, so a row can link back to it. */
  chatId?: string;
  lastRunAt?: string;
  lastRunStatus?: "completed" | "continuing";
  /** The tail of the last report (up to 2 000 characters). */
  lastRunSummary?: string;
  lastArtifactId?: number;
};

export type UserAutomation = {
  id: number;
  name: string;
  instructions: string;
  frequency: string;
  scheduleCron: string | null;
  scheduleTimezone: string | null;
  executionPrompt?: string | null;
  args?: Record<string, unknown> | null;
  definition?: Record<string, unknown> | null;
  enabled: boolean;
  scheduleActive: boolean;
  lastRunAt: string | null;
  lastError: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
};

/** The planner's own reading of the request, returned alongside a creation. */
export type AutomationPlan = {
  name?: string;
  scheduleHuman?: string;
  scheduleCron?: string;
  scheduleTimezone?: string;
  confidence?: number;
  /** Set when the planner stopped to ask something before scheduling. */
  clarificationQuestion?: string | null;
};

export type AutomationPlanResult = {
  created: boolean;
  automation?: UserAutomation;
  plan?: AutomationPlan;
  /** The one question Nova needs answered before it can schedule the job. */
  clarification?: string;
};

const FREQUENCY_KEYS: Record<string, TranslationKey> = {
  hourly: "settings.automations.frequency.hourly",
  daily: "settings.automations.frequency.daily",
  weekdays: "settings.automations.frequency.weekdays",
  weekly: "settings.automations.frequency.weekly",
  custom: "settings.automations.frequency.custom",
};

/** The translation key for a frequency, or null when the server sent an unknown one. */
export function frequencyLabelKey(frequency: string): TranslationKey | null {
  return FREQUENCY_KEYS[frequency] ?? null;
}

/** The row's runtime block, narrowed from free-form JSON into something typed. */
export function automationRuntime(
  automation: Pick<UserAutomation, "definition">
): AutomationRuntime {
  const runtime = (automation.definition ?? {}).runtime;
  if (!runtime || typeof runtime !== "object" || Array.isArray(runtime))
    return {};
  return runtime as AutomationRuntime;
}

/**
 * How long ago a run happened, as a translation key plus its count. The page
 * resolves it with `t()`; keeping the choice here means the wording of "3h
 * ago" and the thresholds behind it live in one tested place.
 */
export function runFreshness(
  iso: string | null,
  now: number = Date.now()
): { key: TranslationKey; vars?: { count: number } } {
  if (!iso) return { key: "settings.automations.time.never" };
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return { key: "settings.automations.time.never" };
  const minutes = Math.round((now - then) / 60_000);
  if (minutes < 1) return { key: "settings.automations.time.justNow" };
  if (minutes < 60)
    return {
      key: "settings.automations.time.minutesAgo",
      vars: { count: minutes },
    };
  const hours = Math.round(minutes / 60);
  if (hours < 24)
    return {
      key: "settings.automations.time.hoursAgo",
      vars: { count: hours },
    };
  return {
    key: "settings.automations.time.daysAgo",
    vars: { count: Math.round(hours / 24) },
  };
}

/** When a row was last touched, for ordering. Unparseable stamps sort last. */
export function lastActivity(automation: UserAutomation): number {
  for (const value of [
    automation.lastRunAt,
    automation.updatedAt,
    automation.createdAt,
  ]) {
    if (!value) continue;
    const time = new Date(value).getTime();
    if (!Number.isNaN(time)) return time;
  }
  return 0;
}

/**
 * Scheduled automations first (they are the ones doing work), then the rest -
 * each group newest activity first. The input is never mutated, and rows with
 * equal stamps keep the server's order because the sort is stable.
 */
export function orderAutomations(rows: UserAutomation[]): UserAutomation[] {
  return [...rows].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return lastActivity(b) - lastActivity(a);
  });
}

export type AutomationSummary = {
  total: number;
  scheduled: number;
  paused: number;
  /** Rows whose last run failed - the ones that need the user's attention. */
  failing: number;
};

/** The counts the page header shows. */
export function summarizeAutomations(
  rows: UserAutomation[]
): AutomationSummary {
  return rows.reduce<AutomationSummary>(
    (summary, row) => ({
      total: summary.total + 1,
      scheduled: summary.scheduled + (row.enabled ? 1 : 0),
      paused: summary.paused + (row.enabled ? 0 : 1),
      failing: summary.failing + (row.lastError ? 1 : 0),
    }),
    { total: 0, scheduled: 0, paused: 0, failing: 0 }
  );
}

/**
 * A refusal the API explained itself. Anything else - an offline browser, a
 * dropped connection - arrives as a plain `Error`/`TypeError` with nothing
 * worth repeating to the user, so callers show their own translated line.
 */
export class AutomationRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationRequestError";
  }
}

/** Throws the server's own message when it sent one, else `fallback`. */
async function throwResponseError(
  response: Response,
  fallback: string
): Promise<never> {
  const data = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  const message = typeof data?.error === "string" ? data.error.trim() : "";
  throw new AutomationRequestError(message || fallback);
}

/** Every automation the workspace owns, in the order the server stores them. */
export async function fetchUserAutomations(): Promise<UserAutomation[]> {
  const response = await fetch("/api/user-automations", {
    credentials: "include",
  });
  if (!response.ok)
    await throwResponseError(response, "Could not load your automations.");
  const data = await response.json().catch(() => null);
  return Array.isArray(data) ? (data as UserAutomation[]) : [];
}

/**
 * Compiles plain language into a scheduled automation. A `created: false`
 * result is not an error: Nova needs one more detail and asks for it.
 */
export async function planUserAutomation(input: {
  prompt: string;
  timezone: string;
}): Promise<AutomationPlanResult> {
  const response = await fetch("/api/user-automations/plan", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: input.prompt, timezone: input.timezone }),
  });
  if (!response.ok)
    await throwResponseError(response, "Nova could not create the automation.");
  const data = (await response
    .json()
    .catch(() => ({}))) as AutomationPlanResult;
  return { ...data, created: Boolean(data.created) };
}

/** Pauses or resumes one automation; the schedule is re-anchored server-side. */
export async function setUserAutomationEnabled(
  id: number,
  enabled: boolean
): Promise<UserAutomation> {
  const response = await fetch(`/api/user-automations/${id}`, {
    method: "PATCH",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!response.ok)
    await throwResponseError(response, "Could not update that automation.");
  return (await response.json()) as UserAutomation;
}

/** Removes one automation and its schedule. Reports it saved stay in Files. */
export async function deleteUserAutomation(id: number): Promise<void> {
  const response = await fetch(`/api/user-automations/${id}`, {
    method: "DELETE",
    credentials: "include",
  });
  if (!response.ok)
    await throwResponseError(response, "Could not delete that automation.");
}
