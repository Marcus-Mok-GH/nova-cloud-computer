import { z } from "zod";
import { completeWithWorkspaceModel } from "./byokGateway";
import { LONG_COMPLETION_TIMEOUT_MS } from "./aiGateway";
import { isValidCron, isValidTimezone } from "@shared/cronSchedule";
import {
  buildScheduleCron,
  deriveScheduleForm,
} from "@shared/automationSchedule";

export type PlannedAutomation = {
  name: string;
  /**
   * The complete plain-language description of the job, including when it
   * runs. Stored as the row's instructions so an edit can show (and revise)
   * the whole description rather than only the latest edit command.
   */
  instructions: string;
  frequency: "hourly" | "daily" | "weekdays" | "weekly" | "custom";
  /** Wall-clock cron fields in `scheduleTimezone`; the scheduler keeps local time across DST. */
  scheduleCron: string;
  scheduleTimezone: string;
  scheduleHuman: string;
  executionPrompt: string;
  args: Record<string, unknown>;
  definition: Record<string, unknown>;
  confidence: number;
  needsClarification: boolean;
  clarificationQuestion: string | null;
};

/**
 * Validates a 6-field cron expression whose first field is "0" (seconds).
 * Delegates to the scheduler's evaluator so a plan the planner accepts is
 * exactly a schedule the scheduler can run - a regex alone would let an
 * out-of-range field (0 60 9 * * *) through and the row would never fire.
 */
function validCron(cron: string): boolean {
  return isValidCron(cron);
}

function validTimezone(timezone: string): boolean {
  return isValidTimezone(timezone);
}

function sanitizePlan(plan: PlannedAutomation): PlannedAutomation {
  // The cron fields are wall-clock in scheduleTimezone, so an invalid zone
  // cannot be papered over by substituting the user's zone (the old UTC
  // contract could: the instant was already converted). Rejecting here
  // feeds the retry loop a fresh attempt instead of a shifted schedule.
  if (!validTimezone(plan.scheduleTimezone))
    throw new AutomationPlanValidationError(
      "Nova generated an invalid timezone. Please name the timezone explicitly and try again.",
      "scheduleTimezone:invalid_timezone"
    );
  const timezone = plan.scheduleTimezone;
  const normalized: PlannedAutomation = {
    ...plan,
    name: plan.name.trim().slice(0, 120),
    instructions: (plan.instructions ?? "").trim().slice(0, 8000),
    scheduleTimezone: timezone,
    executionPrompt: plan.executionPrompt.trim().slice(0, 8000),
  };
  if (!validCron(normalized.scheduleCron))
    throw new AutomationPlanValidationError(
      "Nova generated an invalid schedule. Please describe the timing more explicitly and try again.",
      "scheduleCron:invalid_cron"
    );
  if (normalized.needsClarification && !normalized.clarificationQuestion)
    throw new AutomationPlanValidationError(
      "Nova could not explain what needs clarification.",
      "clarificationQuestion:missing"
    );
  if (!normalized.needsClarification && normalized.confidence < 0.55)
    throw new AutomationPlanValidationError(
      "Nova is not confident enough to create this automation safely. Please make the schedule and task more explicit.",
      "confidence:below_minimum"
    );
  if (normalized.needsClarification)
    normalized.confidence = Math.min(normalized.confidence, 0.54);
  return normalized;
}

const automationSystemPrompt = (userTimezone: string, now: string) =>
  [
    "You are Nova's automation compiler. Convert a user's natural-language recurring-job request into a safe, executable structured automation.",
    "Return ONLY the requested JSON object. Do not wrap it in markdown fences or add commentary.",
    "The scheduler accepts exactly six cron fields: second minute hour day-of-month month day-of-week. The first field MUST be 0. Never schedule more frequently than once per minute.",
    `The user's IANA timezone is ${userTimezone}. Current UTC time is ${now}. The scheduler reads scheduleCron as wall-clock time in scheduleTimezone, so store the local time the user asked for (9 AM in Asia/Tokyo is hour 9) and store that timezone in scheduleTimezone. Do NOT convert the time to UTC: the scheduler keeps the same local wall-clock time across daylight-saving changes. If the user named another timezone, use that one as scheduleTimezone.`,
    "instructions is a complete plain-language description of the whole job, including when it runs, written so the user can read it back later and recognize their automation.",
    "If the user did not provide a usable schedule, choose needsClarification=true and ask exactly one concise question about when it should run. Do not silently invent a schedule.",
    "If the requested task is destructive, irreversible, security-sensitive, asks for secrets, or requires an unavailable external integration, do not invent permissions or credentials. Mark the definition with requiresApproval=true and explain the limitation in definition.constraints.",
    "executionPrompt is the prompt that will be sent to Nova's LLM at every run. It must contain the user's intent, relevant args, explicit boundaries, and an instruction to report what it actually did rather than claim unavailable actions.",
    "args should contain reusable parameters extracted from the request, such as repository, paths, recipient, filters, thresholds, or output format. Never put passwords, API keys, bot tokens, cookies, or other secrets into args.",
    "definition should be a compact machine-readable plan with intent, trigger, steps, args, output, constraints, and safety fields. Do not put executable code in it.",
  ].join("\n");

const plannedAutomationSchema = z
  .object({
    name: z.string(),
    // Optional on the wire: a model that omits it falls back to the user's
    // own words (create) or the current instructions (edit) at apply time.
    // The JSON schema below still requires it, so compliant models send it.
    instructions: z.string().optional(),
    frequency: z.enum(["hourly", "daily", "weekdays", "weekly", "custom"]),
    scheduleCron: z.string(),
    scheduleTimezone: z.string(),
    scheduleHuman: z.string(),
    executionPrompt: z.string(),
    args: z.record(z.string(), z.unknown()),
    definition: z.record(z.string(), z.unknown()),
    confidence: z.number().finite().min(0).max(1),
    needsClarification: z.boolean(),
    clarificationQuestion: z.string().nullable(),
  })
  .strict();

const plannedAutomationJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "name",
    "instructions",
    "frequency",
    "scheduleCron",
    "scheduleTimezone",
    "scheduleHuman",
    "executionPrompt",
    "args",
    "definition",
    "confidence",
    "needsClarification",
    "clarificationQuestion",
  ],
  properties: {
    name: { type: "string" },
    instructions: { type: "string" },
    frequency: {
      type: "string",
      enum: ["hourly", "daily", "weekdays", "weekly", "custom"],
    },
    scheduleCron: { type: "string" },
    scheduleTimezone: { type: "string" },
    scheduleHuman: { type: "string" },
    executionPrompt: { type: "string" },
    args: { type: "object" },
    definition: { type: "object" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    needsClarification: { type: "boolean" },
    clarificationQuestion: { type: ["string", "null"] },
  },
} as const;

class AutomationPlanValidationError extends Error {
  constructor(
    message: string,
    readonly diagnostic: string
  ) {
    super(message);
    this.name = "AutomationPlanValidationError";
  }
}

const planSchemaFields = new Set(
  Object.keys(plannedAutomationJsonSchema.properties)
);

function summarizePlanSchemaIssues(error: z.ZodError): string {
  const details = error.issues.slice(0, 8).map(issue => {
    const path =
      issue.path
        .map(part =>
          typeof part === "number"
            ? "[index]"
            : typeof part === "string" && planSchemaFields.has(part)
              ? part
              : "[nested]"
        )
        .join(".") || "$";
    const expected =
      issue.code === "invalid_type" ? ` expected=${issue.expected}` : "";
    return `${path}:${issue.code}${expected}`;
  });
  return `invalid_schema (${error.issues.length} issue(s)): ${details.join(", ")}`;
}

function parsePlan(raw: string): PlannedAutomation {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new AutomationPlanValidationError(
      "Nova returned an invalid automation plan. Please try again.",
      "invalid_json"
    );
  }
  const result = plannedAutomationSchema.safeParse(parsed);
  if (!result.success) {
    throw new AutomationPlanValidationError(
      "Nova returned an invalid automation plan. Please try again.",
      summarizePlanSchemaIssues(result.error)
    );
  }
  return { ...result.data, instructions: result.data.instructions ?? "" };
}

function assertUsableRequest(text: string, tooShort: string) {
  if (text.length < 3) throw new Error(tooShort);
  if (text.length > 8000)
    throw new Error(
      "That automation request is too long. Keep it under 8,000 characters."
    );
}

const planOutputContract =
  "The output MUST conform to this JSON Schema exactly. Include every required property, use the specified types and enum values, and do not add any other top-level properties:";

/**
 * Runs one planner prompt to a sanitized plan. The model returns free-form
 * text, so parsing/sanitizing failures retry (up to three attempts) while
 * gateway failures (configuration, rate limit, unreachable) propagate
 * immediately: every attempt claims an inference allowance unit, so
 * retrying those would silently burn up to three allowances per request.
 */
async function completePlan(
  ownerId: number,
  prompt: string
): Promise<PlannedAutomation> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // The planner emits a full JSON plan in one non-streaming completion, so
    // the built-in gateway's snappy 25s request timeout regularly aborts it
    // mid-generation. Give it the same patient budget as chat completions.
    const result = await completeWithWorkspaceModel(
      ownerId,
      `${prompt}\n\nReply with ONLY the JSON object.`,
      undefined,
      undefined,
      LONG_COMPLETION_TIMEOUT_MS
    );
    const raw = result.text.trim();
    try {
      if (!raw) {
        throw new AutomationPlanValidationError(
          "Nova did not return an automation plan.",
          "empty_response"
        );
      }
      return sanitizePlan(parsePlan(raw));
    } catch (error) {
      lastError = error;
      const diagnostic =
        error instanceof AutomationPlanValidationError
          ? error.diagnostic
          : "unexpected_plan_validation_error";
      console.warn(
        `Automation planning attempt ${attempt + 1} failed: ${diagnostic}`
      );
    }
  }

  throw new Error(
    lastError instanceof Error
      ? lastError.message
      : "Nova could not create the automation plan. Please try again."
  );
}

export async function planAutomation(
  ownerId: number,
  request: string,
  userTimezone = "UTC"
) {
  const cleaned = request.trim();
  assertUsableRequest(cleaned, "Tell Nova what you want the automation to do.");
  const prompt = [
    automationSystemPrompt(userTimezone, new Date().toISOString()),
    planOutputContract,
    JSON.stringify(plannedAutomationJsonSchema, null, 2),
    `Convert this automation request into the requested JSON object.\n${cleaned}`,
  ].join("\n");
  return completePlan(ownerId, prompt);
}

/** The current automation as the edit planner may see it: no runtime bookkeeping. */
export type ExistingAutomationForEdit = {
  name: string;
  instructions: string;
  frequency: string;
  scheduleCron: string;
  scheduleTimezone: string;
  executionPrompt: string;
  args: Record<string, unknown>;
  definition: Record<string, unknown>;
};

const automationEditSystemPrompt = (userTimezone: string, now: string) =>
  [
    automationSystemPrompt(userTimezone, now),
    "You are now REVISING an existing automation, not creating a new one. Return the complete revised plan in the same JSON schema.",
    "Change only what the user's edit request asks for. Every field the edit does not touch - name, task, executionPrompt, args, and definition constraints - must carry over from the current automation faithfully, copied rather than rewritten in new words.",
    "instructions must be the complete revised plain-language description of the whole job with the change folded in (never just the edit command, and never a before/after explanation). executionPrompt likewise is the complete revised prompt.",
    "Keep the current scheduleTimezone unless the edit asks to change the timezone or names a different one. scheduleHuman must describe the revised schedule, naming the timezone when it is not the user's.",
    "If the edit request is ambiguous about what should change, choose needsClarification=true and ask exactly one concise question. Do not guess at a destructive or irreversible change.",
  ].join("\n");

/**
 * Compiles a natural-language edit ("move it to weekday evenings", "also
 * check the backup folder") into a revised plan for an existing automation.
 * Nothing is written here: the caller previews the plan against the current
 * row and applies it only after the user confirms, so a misread edit can
 * never silently rewrite a live schedule.
 */
export async function planAutomationEdit(
  ownerId: number,
  existing: ExistingAutomationForEdit,
  editRequest: string,
  userTimezone = "UTC"
) {
  const cleaned = editRequest.trim();
  assertUsableRequest(cleaned, "Tell Nova what change you want to make.");
  const definitionForPlanner = { ...existing.definition };
  delete definitionForPlanner.runtime;
  // A legacy row's cron is UTC fields. Present it to the planner already
  // converted to the equivalent wall-clock fields in its own timezone, so
  // preserving "the same time" is a copy, not arithmetic the model can
  // misjudge. Advanced legacy expressions keep their raw cron plus a note.
  const derived = deriveScheduleForm({
    scheduleCron: existing.scheduleCron,
    scheduleTimezone: existing.scheduleTimezone,
    definition: existing.definition,
  });
  let currentCron = existing.scheduleCron;
  let currentFrequency = existing.frequency;
  if (!derived.advanced) {
    try {
      currentCron = buildScheduleCron(derived);
      currentFrequency = derived.frequency;
    } catch {
      /* keep the stored reading below */
    }
  }
  const current: Record<string, unknown> = {
    name: existing.name,
    instructions: existing.instructions,
    frequency: currentFrequency,
    scheduleCron: currentCron,
    scheduleTimezone: existing.scheduleTimezone,
    executionPrompt: existing.executionPrompt,
    args: existing.args,
    definition: definitionForPlanner,
  };
  const legacyNote =
    derived.legacy && derived.advanced
      ? "The current scheduleCron was stored as UTC fields and does not fit the preset shapes. In the revised plan, express the same fire times as wall-clock fields in scheduleTimezone (converting the time of day from UTC) unless the edit itself changes the time."
      : "";
  const prompt = [
    automationEditSystemPrompt(userTimezone, new Date().toISOString()),
    planOutputContract,
    JSON.stringify(plannedAutomationJsonSchema, null, 2),
    "Current automation (JSON):",
    JSON.stringify(current, null, 2),
    legacyNote,
    `Apply this edit to the current automation and return the complete revised plan as the requested JSON object.\n${cleaned}`,
  ]
    .filter(Boolean)
    .join("\n");
  return completePlan(ownerId, prompt);
}
