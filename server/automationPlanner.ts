import { z } from "zod";
import { completeWithWorkspaceModel } from "./byokGateway";
import { LONG_COMPLETION_TIMEOUT_MS } from "./aiGateway";
import { isValidCron } from "./cron";

export type PlannedAutomation = {
  name: string;
  frequency: "hourly" | "daily" | "weekdays" | "weekly" | "custom";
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
  try {
    Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    return true;
  } catch {
    return timezone === "UTC";
  }
}

function sanitizePlan(
  plan: PlannedAutomation,
  userTimezone: string
): PlannedAutomation {
  const timezone = validTimezone(plan.scheduleTimezone)
    ? plan.scheduleTimezone
    : userTimezone;
  const normalized = {
    ...plan,
    name: plan.name.trim().slice(0, 120),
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
    "The scheduler accepts exactly six cron fields: second minute hour day-of-month month day-of-week, in UTC. The first field MUST be 0. Never schedule more frequently than once per minute.",
    `The user's IANA timezone is ${userTimezone}. Current UTC time is ${now}. Convert explicit local times into a UTC cron using this timezone. Store the original timezone too. If the request depends on daylight-saving changes, set definition.scheduleNote explaining that the current scheduler is UTC-based and set needsClarification=true if exact local wall-clock behavior cannot be represented safely.`,
    "If the user did not provide a usable schedule, choose needsClarification=true and ask exactly one concise question about when it should run. Do not silently invent a schedule.",
    "If the requested task is destructive, irreversible, security-sensitive, asks for secrets, or requires an unavailable external integration, do not invent permissions or credentials. Mark the definition with requiresApproval=true and explain the limitation in definition.constraints.",
    "executionPrompt is the prompt that will be sent to Nova's LLM at every run. It must contain the user's intent, relevant args, explicit boundaries, and an instruction to report what it actually did rather than claim unavailable actions.",
    "args should contain reusable parameters extracted from the request, such as repository, paths, recipient, filters, thresholds, or output format. Never put passwords, API keys, bot tokens, cookies, or other secrets into args.",
    "definition should be a compact machine-readable plan with intent, trigger, steps, args, output, constraints, and safety fields. Do not put executable code in it.",
  ].join("\n");

const plannedAutomationSchema = z
  .object({
    name: z.string(),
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
  return result.data;
}

export async function planAutomation(
  ownerId: number,
  request: string,
  userTimezone = "UTC"
) {
  const cleaned = request.trim();
  if (cleaned.length < 3)
    throw new Error("Tell Nova what you want the automation to do.");
  if (cleaned.length > 8000)
    throw new Error(
      "That automation request is too long. Keep it under 8,000 characters."
    );
  const now = new Date().toISOString();
  const prompt = [
    automationSystemPrompt(userTimezone, now),
    "The output MUST conform to this JSON Schema exactly. Include every required property, use the specified types and enum values, and do not add any other top-level properties:",
    JSON.stringify(plannedAutomationJsonSchema, null, 2),
    `Convert this automation request into the requested JSON object.\n${cleaned}`,
  ].join("\n");

  // The model returns free-form text. Instruct it to emit the plan as a single
  // JSON object and retry only when parsing/sanitizing the returned plan fails,
  // so model output quirks cannot break automation creation. Gateway failures
  // (configuration, rate limit, unreachable) must propagate immediately: every
  // attempt claims an inference allowance unit, so retrying them would silently
  // burn up to three allowances for a single request.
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
      return sanitizePlan(parsePlan(raw), userTimezone);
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
