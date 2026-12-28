import {
  planAutomation,
  planAutomationEdit,
} from "../automationPlanner";
import { isValidCron } from "../cron";
import {
  deriveScheduleForm,
  withWallClockSchedule,
} from "@shared/automationSchedule";
import { recordScheduleClarification } from "../schedulingClarification";
import type { ToolCtx, ToolExecution } from "./types";

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

const automationToolsWebOnlyResult = (verb: string): ToolExecution => ({
  ok: false,
  result: `No automation was ${verb}: automation tools are available only from a live Nova web-chat or Telegram request. Ask the user to retry from the web chat or Telegram.`,
  action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
});

function automationChannelAllowed(channel?: string): boolean {
  return channel === "web" || channel === "telegram";
}

/** The definition without its server-owned runtime block, for comparing
 *  whether anything but runner bookkeeping changed between two reads. */
function stripRuntime(
  definition: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const { runtime: _runtime, ...rest } = definition ?? {};
  return rest;
}

const TIMEZONE_QUESTION =
  "Which timezone should I use for this schedule? Reply with your city and country, or an IANA timezone like Asia/Tokyo.";

/**
 * Best-effort IANA zone named in free text ("Tokyo", "Europe/London",
 * "my timezone is America/New_York."). Explicit zone-like tokens are
 * validated with the formatter first - including names the supported-values
 * enumeration omits (UTC, Etc/UTC, Asia/Kolkata) - with trailing punctuation
 * stripped. Otherwise a city segment that maps to exactly one supported
 * zone is accepted.
 * Returns undefined when nothing unambiguous is named - never guess.
 */
function inferTimezoneFromText(text: string): string | undefined {
  const tokenCandidates = text
    .split(/[\s,;:()[\]]+/)
    .map(token =>
      token
        .replace(/^[^\w/+.-]+/, "")
        .replace(/[^\w/+.-]+$/, "")
        .replace(/\.+$/, "")
    )
    .filter(token => /^[A-Za-z][A-Za-z0-9_+\-.]*(\/[A-Za-z0-9_+\-.]+){0,2}$/.test(token));
  for (const token of tokenCandidates) {
    if (validTimezone(token)) return token;
  }
  const supported =
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [];
  if (!supported.length) return undefined;
  const haystack = ` ${text.toLowerCase()} `;
  const exact = supported.find(zone =>
    haystack.includes(` ${zone.toLowerCase()} `)
  );
  if (exact) return exact;
  const cityMatches = supported.filter(zone => {
    const city = zone.split("/").pop()?.toLowerCase().replace(/_/g, " ");
    return city ? haystack.includes(` ${city} `) || haystack.includes(` ${city},`) : false;
  });
  return cityMatches.length === 1 ? cityMatches[0] : undefined;
}

function resolvedTimezone(
  ctx: ToolCtx,
  fallbackTimezone?: string
): string | undefined {
  const candidates = [ctx.scheduleTimezone, fallbackTimezone];
  for (const candidate of candidates) {
    if (candidate && validTimezone(candidate)) return candidate;
  }
  if (ctx.channel === "telegram") {
    // A timezone answered in an earlier clarification round stays valid for
    // later rounds (the planner may ask about the time next), so scan every
    // retained answer, newest first, plus the original request.
    const retained = [
      // Reverse a copy: reversing the retained array in place would reorder
      // it for the planner below and for later clarification rounds.
      ...(ctx.scheduleClarification?.clarifications ?? []).slice().reverse(),
      ctx.scheduleClarification?.request ?? "",
    ];
    for (const answer of retained) {
      const inferred = inferTimezoneFromText(answer);
      if (inferred) return inferred;
    }
    const inferredFromRequest = inferTimezoneFromText(
      typeof ctx.args.request === "string" ? ctx.args.request : ""
    );
    if (inferredFromRequest) return inferredFromRequest;
  }
  return undefined;
}

/**
 * The automation ids the model passed, deduplicated. Returns null when any
 * supplied entry is not a positive integer: the caller must then fail the
 * whole request without touching anything, so a request like
 * `{ids: [42, 0]}` can never delete the valid half. An absent id/ids pair
 * yields an empty list.
 */
function automationIds(ctx: ToolCtx): number[] | null {
  // delete_automation takes one `id` or several `ids`; edit_automation one
  // `id`. Combine both spellings so either shape resolves.
  const rawIds = ctx.args.ids;
  const values = [
    ...(Array.isArray(rawIds) ? rawIds : rawIds === undefined ? [] : [rawIds]),
    ...(ctx.args.id === undefined ? [] : [ctx.args.id]),
  ];
  const valid = values.every(
    value =>
      typeof value === "number" && Number.isInteger(value) && value > 0
  );
  if (!valid) return null;
  return Array.from(new Set(values as number[]));
}

function automationInvalidIdsResult(verb: string): ToolExecution {
  return {
    ok: false,
    result:
      `No automation was ${verb}: every id must be a positive whole number. ` +
      `Call list_automations to see the valid ids and retry; nothing was changed.`,
    action: {
      kind: "tool" as const,
      name: "automation",
      operation: "failed" as const,
    },
  };
}

function automationNotFound(
  ctx: ToolCtx,
  ids: number[],
  missing: number[]
): ToolExecution {
  return {
    ok: false,
    result:
      `No automation with id ${missing.join(", ")} exists in this workspace. ` +
      `Call list_automations to see the valid ids${
        ids.length ? ` (requested: ${ids.join(", ")})` : ""
      }; the id argument was ${JSON.stringify(ctx.args.id ?? ctx.args.ids)}.`,
    action: {
      kind: "tool" as const,
      name: "automation",
      operation: "failed" as const,
    },
  };
}

/** Build and create one recurring automation from the exact current web or Telegram message. */
export async function toolScheduleAutomation(ctx: ToolCtx) {
  const request = ctx.args.request;
  if (typeof request !== "string" || request !== ctx.scheduleUserMessage) {
    return {
      ok: false,
      result:
        "No automation was created: request must exactly match the user's latest message. Retry with that exact message unchanged; do not ask the user to restate it.",
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }
  if (!automationChannelAllowed(ctx.channel)) {
    return {
      ok: false,
      result:
        "No automation was created: scheduling is available only from a live Nova web-chat or Telegram request. Ask the user to retry from the web chat or Telegram.",
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }
  const savePendingClarification = async (question: string) => {
    if (!ctx.chatId) return;
    await recordScheduleClarification(ctx.ownerId, ctx.chatId, {
      request: ctx.scheduleClarification?.request ?? request,
      clarifications: [
        ...(ctx.scheduleClarification?.clarifications ?? []),
        ...(ctx.scheduleClarification ? [request] : []),
      ],
      question,
    });
  };
  const timezone = resolvedTimezone(ctx);
  if (!timezone) {
    if (ctx.channel === "telegram") {
      await savePendingClarification(TIMEZONE_QUESTION);
      return {
        ok: true,
        result: `No automation was created yet because Nova does not know which timezone to use over Telegram. Ask the user this concise question: ${TIMEZONE_QUESTION} If they answer it, call schedule_automation with only their exact latest reply; the original request is retained and their answer will be appended automatically. Do not ask them to restate the full request. If they send an unrelated message, handle it normally without reusing this request.`,
      };
    }
    return {
      ok: false,
      result:
        "No automation was created because the browser timezone is missing or invalid. Ask the user to refresh Nova and try again.",
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }

  const planningRequest = ctx.scheduleClarification
    ? [
        ctx.scheduleClarification.request,
        ...ctx.scheduleClarification.clarifications.map(
          answer => `Clarification: ${answer}`
        ),
        `Clarification: ${request}`,
      ].join("\n\n")
    : request;
  const plan = await planAutomation(ctx.ownerId, planningRequest, timezone);
  if (plan.needsClarification) {
    const clarificationQuestion =
      typeof plan.clarificationQuestion === "string" &&
      plan.clarificationQuestion.trim()
        ? plan.clarificationQuestion.trim()
        : "Which schedule detail should I use?";
    await savePendingClarification(clarificationQuestion);
    return {
      ok: true,
      result: `No automation was created because a detail is ambiguous. Ask the user this concise question: ${clarificationQuestion} If they answer it, call schedule_automation with only their exact latest reply; the original request is retained and their answer will be appended automatically. Do not ask them to restate the full request. If they send an unrelated message, handle it normally without reusing this request.`,
    };
  }
  if (plan.definition.requiresApproval === true) {
    return {
      ok: false,
      result:
        "No automation was created. This plan is marked as requiring approval because it is destructive, irreversible, security-sensitive, requests secrets, or depends on an unavailable integration. Explain the limitation and ask the user for explicit approval or a safer revised request; do not create it automatically.",
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }
  // The evaluator's own check, not a regex: a syntactically valid but
  // out-of-range field (0 60 9 * * *) would enable a row that never runs.
  if (!isValidCron(plan.scheduleCron)) {
    const clarificationQuestion = "What schedule timing should I use?";
    await savePendingClarification(clarificationQuestion);
    return {
      ok: false,
      result: `No automation was created because the generated schedule is invalid. Ask the user: ${clarificationQuestion} Pass their exact next reply to schedule_automation; Nova will append it to the original request. Do not ask them to restate the full request.`,
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }

  // Deferred import avoids a runtime cycle: userAutomations imports agentRuns,
  // which imports the workspace agent and its executor.
  const {
    createUserAutomation,
    deleteUserAutomation,
    updateUserAutomation,
  } = await import("../userAutomations");
  const automation = await createUserAutomation(ctx.ownerId, {
    name: plan.name,
    instructions: plan.instructions || planningRequest,
    frequency: plan.frequency,
    scheduleCron: plan.scheduleCron,
    // The plan's timezone, not the browser's: the cron is wall-clock in the
    // plan timezone, so storing a different label would move the fire time.
    // (Sanitized plans already fall back to the browser timezone when the
    // model names none, so the two agree unless the user named a zone.)
    scheduleTimezone: plan.scheduleTimezone,
    executionPrompt: plan.executionPrompt,
    args: plan.args,
    definition: withWallClockSchedule(plan.definition),
  });

  try {
    const enabled = await updateUserAutomation(ctx.ownerId, automation.id, {
      enabled: true,
    });
    if (!enabled) throw new Error("Nova could not enable the scheduled automation.");
    return {
      ok: true,
      result: `Created and enabled “${plan.name}” (${plan.scheduleHuman}, ${plan.scheduleTimezone}). The original request and any clarification answers were saved together.`,
      action: { kind: "tool" as const, name: plan.name, operation: "created" as const },
    };
  } catch (error) {
    await deleteUserAutomation(ctx.ownerId, automation.id).catch(() => {});
    return {
      ok: false,
      result:
        error instanceof Error
          ? `No automation was left enabled because enabling it failed: ${error.message}`
          : "No automation was left enabled because enabling it failed. Please try again.",
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }
}

/** List this workspace's automations so the model can refer to them by id. */
export async function toolListAutomations(ctx: ToolCtx): Promise<ToolExecution> {
  if (!automationChannelAllowed(ctx.channel)) {
    return automationToolsWebOnlyResult("listed");
  }
  const { listUserAutomations } = await import("../userAutomations");
  const rows = await listUserAutomations(ctx.ownerId);
  if (!rows.length) {
    return {
      ok: true,
      result:
        "This workspace has no automations yet. Call schedule_automation with the user's exact latest message to create one.",
      action: { kind: "tool" as const, name: "automations", operation: "listed" as const },
    };
  }
  const lines = rows.map(row => {
    const form = deriveScheduleForm({
      scheduleCron: row.scheduleCron,
      scheduleTimezone: row.scheduleTimezone,
      definition: row.definition ?? {},
    });
    const schedule = form.advanced
      ? `cron ${row.scheduleCron} (${row.scheduleTimezone})`
      : `${form.frequency} at ${form.time}${
          form.frequency === "weekly" || form.frequency === "custom"
            ? ` on weekdays ${form.weekdays.join(",") || "(every day)"}`
            : ""
        } (${row.scheduleTimezone})`;
    const lastRun = row.lastRunAt
      ? `last run ${new Date(row.lastRunAt).toISOString().slice(0, 10)}`
      : "never run";
    return `Automation ${row.id} - ${row.name} [${row.enabled ? "enabled" : "paused"}; ${schedule}; ${lastRun}]: ${row.instructions}`;
  });
  return {
    ok: true,
    result:
      "Automations in this workspace (refer to them by id in edit_automation and delete_automation):\n" +
      lines.join("\n"),
    action: { kind: "tool" as const, name: "automations", operation: "listed" as const },
  };
}

/**
 * Revise one existing automation from the exact current web or Telegram message.
 * The edit planner compiles the change into a complete revised plan; the
 * server-owned runtime block and schedule-semantics marker are preserved
 * exactly as the web UI's apply path preserves them, and an optimistic
 * concurrency check stops a stale write from overwriting a newer edit.
 */
export async function toolEditAutomation(ctx: ToolCtx): Promise<ToolExecution> {
  const request = ctx.args.request;
  if (typeof request !== "string" || request !== ctx.scheduleUserMessage) {
    return {
      ok: false,
      result:
        "No automation was edited: request must exactly match the user's latest message. Retry with that exact message unchanged; do not ask the user to restate it.",
      action: { kind: "tool" as const, name: "edit automation", operation: "failed" as const },
    };
  }
  if (!automationChannelAllowed(ctx.channel)) {
    return automationToolsWebOnlyResult("edited");
  }
  const ids = automationIds(ctx);
  if (ids === null) return automationInvalidIdsResult("edited");
  if (ids.length !== 1) {
    return {
      ok: false,
      result:
        "No automation was edited: edit_automation edits exactly one automation. Call list_automations, pick the id, and retry with that single id.",
      action: { kind: "tool" as const, name: "edit automation", operation: "failed" as const },
    };
  }
  const id = ids[0];
  const {
    getUserAutomation,
    updateUserAutomation,
    withPreservedRuntime,
  } = await import("../userAutomations");
  const existing = await getUserAutomation(ctx.ownerId, id);
  if (!existing) return automationNotFound(ctx, ids, [id]);

  const planningRequest = ctx.scheduleClarification
    ? [
        ctx.scheduleClarification.request,
        ...ctx.scheduleClarification.clarifications.map(
          answer => `Clarification: ${answer}`
        ),
        `Clarification: ${request}`,
      ].join("\n\n")
    : request;
  const savePendingClarification = async (question: string) => {
    if (!ctx.chatId) return;
    await recordScheduleClarification(ctx.ownerId, ctx.chatId, {
      request: ctx.scheduleClarification?.request ?? request,
      clarifications: [
        ...(ctx.scheduleClarification?.clarifications ?? []),
        ...(ctx.scheduleClarification ? [request] : []),
      ],
      question,
    });
  };

  const timezone = resolvedTimezone(ctx, existing.scheduleTimezone);
  if (!timezone) {
    if (ctx.channel === "telegram") {
      await savePendingClarification(TIMEZONE_QUESTION);
      return {
        ok: true,
        result: `No automation was edited yet because Nova does not know which timezone to use over Telegram. Ask the user this concise question: ${TIMEZONE_QUESTION} If they answer it, call edit_automation again with the same id and only their exact latest reply as request; the original edit request is retained and their answer will be appended automatically. Do not ask them to restate the full request. If they send an unrelated message, handle it normally without reusing this request.`,
      };
    }
    return {
      ok: false,
      result:
        "No automation was edited because the browser timezone is missing or invalid. Ask the user to refresh Nova and try again.",
      action: { kind: "tool" as const, name: "edit automation", operation: "failed" as const },
    };
  }

  const plan = await planAutomationEdit(
    ctx.ownerId,
    {
      name: existing.name,
      instructions: existing.instructions,
      frequency: existing.frequency,
      scheduleCron: existing.scheduleCron,
      scheduleTimezone: existing.scheduleTimezone,
      executionPrompt: existing.executionPrompt,
      args: existing.args ?? {},
      definition: existing.definition ?? {},
    },
    planningRequest,
    timezone
  );
  if (plan.needsClarification) {
    const clarificationQuestion =
      typeof plan.clarificationQuestion === "string" &&
      plan.clarificationQuestion.trim()
        ? plan.clarificationQuestion.trim()
        : "Which detail should I change?";
    await savePendingClarification(clarificationQuestion);
    return {
      ok: true,
      result: `No automation was edited because a detail is ambiguous. Ask the user this concise question: ${clarificationQuestion} If they answer it, call edit_automation again with the same id and only their exact latest reply as request; the original edit request is retained and their answer will be appended automatically. Do not ask them to restate the full request. If they send an unrelated message, handle it normally without reusing this request.`,
    };
  }
  if (plan.definition.requiresApproval === true) {
    return {
      ok: false,
      result:
        "No automation was edited. This revised plan is marked as requiring approval because it is destructive, irreversible, security-sensitive, requests secrets, or depends on an unavailable integration. Explain the limitation and ask the user for explicit approval or a safer revised request; do not apply it automatically.",
      action: { kind: "tool" as const, name: "edit automation", operation: "failed" as const },
    };
  }
  if (!isValidCron(plan.scheduleCron)) {
    const clarificationQuestion = "What schedule timing should I use?";
    await savePendingClarification(clarificationQuestion);
    return {
      ok: false,
      result: `No automation was edited because the generated schedule is invalid. Ask the user: ${clarificationQuestion} Pass their exact next reply to edit_automation with the same id; Nova will append it to the original edit request. Do not ask them to restate the full request.`,
      action: { kind: "tool" as const, name: "edit automation", operation: "failed" as const },
    };
  }

  // Mirror the web UI's apply path (app.ts PATCH): the planner's definition
  // keeps the runner's runtime block, and because a schedule edit stamps
  // wall-clock semantics it goes through withWallClockSchedule rather than
  // the definition-only preservation, exactly as a schedule save does.
  // The runtime is preserved atomically by the UPDATE itself
  // (preserveStoredRuntime): the runner may finish a run while the planner
  // is thinking, writing under its claim timestamp so the version guard
  // still matches - a snapshot overlay read now would still lose to a
  // runner write landing after the read but before this UPDATE.
  const definition = withWallClockSchedule(
    withPreservedRuntime(existing.definition ?? {}, plan.definition ?? {})
  );
  const updated = await updateUserAutomation(
    ctx.ownerId,
    id,
    {
      name: plan.name || existing.name,
      instructions: plan.instructions?.trim()
        ? plan.instructions
        : existing.instructions,
      frequency: plan.frequency,
      scheduleCron: plan.scheduleCron,
      scheduleTimezone: plan.scheduleTimezone,
      executionPrompt: plan.executionPrompt,
      args: plan.args ?? existing.args ?? {},
      definition,
    },
    {
      expectedUpdatedAt: existing.updatedAt ?? undefined,
      preserveStoredRuntime: true,
    }
  );
  if (!updated) {
    // The version guard rejected the write: either a concurrent edit moved
    // the row (retry against the current version) or only the runner's
    // bookkeeping moved under the same timestamp. Re-read once: if the
    // non-runtime fields are all unchanged, retry with the fresh runtime
    // overlaid so the runner's latest summary/artifact survive. Any other
    // concurrent change (name, args, non-runtime definition, ...) fails
    // closed below instead of being overwritten.
    const fresh = await getUserAutomation(ctx.ownerId, id).catch(
      () => undefined
    );
    const onlyRuntimeMoved =
      fresh &&
      fresh.scheduleCron === existing.scheduleCron &&
      fresh.scheduleTimezone === existing.scheduleTimezone &&
      fresh.frequency === existing.frequency &&
      fresh.name === existing.name &&
      fresh.instructions === existing.instructions &&
      fresh.executionPrompt === existing.executionPrompt &&
      fresh.enabled === existing.enabled &&
      JSON.stringify(fresh.args ?? {}) ===
        JSON.stringify(existing.args ?? {}) &&
      JSON.stringify(stripRuntime(fresh.definition)) ===
        JSON.stringify(stripRuntime(existing.definition));
    if (onlyRuntimeMoved) {
      const freshDefinition = withWallClockSchedule(
        withPreservedRuntime(fresh.definition ?? {}, plan.definition ?? {})
      );
      const retried = await updateUserAutomation(
        ctx.ownerId,
        id,
        {
          name: plan.name || fresh.name,
          instructions: plan.instructions?.trim()
            ? plan.instructions
            : fresh.instructions,
          frequency: plan.frequency,
          scheduleCron: plan.scheduleCron,
          scheduleTimezone: plan.scheduleTimezone,
          executionPrompt: plan.executionPrompt,
          args: plan.args ?? fresh.args ?? {},
          definition: freshDefinition,
        },
        {
          expectedUpdatedAt: fresh.updatedAt ?? undefined,
          preserveStoredRuntime: true,
        }
      );
      if (retried) {
        return {
          ok: true,
          result: `Edited “${retried.name}” (id ${retried.id}): ${plan.scheduleHuman}, ${retried.scheduleTimezone}. It is ${retried.enabled ? "still enabled" : "still paused"}; the change applies from its next scheduled run.`,
          action: { kind: "tool" as const, name: retried.name, operation: "updated" as const },
        };
      }
    }
    return {
      ok: false,
      result:
        `No automation was edited: “${existing.name}” changed since it was read (it may have been edited or deleted in another tab or run). Call list_automations and retry against the current version.`,
      action: { kind: "tool" as const, name: existing.name, operation: "failed" as const },
    };
  }
  return {
    ok: true,
    result: `Edited “${updated.name}” (id ${updated.id}): ${plan.scheduleHuman}, ${updated.scheduleTimezone}. It is ${updated.enabled ? "still enabled" : "still paused"}; the change applies from its next scheduled run.`,
    action: { kind: "tool" as const, name: updated.name, operation: "updated" as const },
  };
}

/** Delete one or more of this workspace's automations by id. Irreversible. */
export async function toolDeleteAutomation(ctx: ToolCtx): Promise<ToolExecution> {
  if (!automationChannelAllowed(ctx.channel)) {
    return automationToolsWebOnlyResult("deleted");
  }
  const ids = automationIds(ctx);
  if (ids === null) return automationInvalidIdsResult("deleted");
  if (!ids.length) {
    return {
      ok: false,
      result:
        "No automation was deleted: pass the id (or ids) to delete. Call list_automations to see the valid ids; never guess one.",
      action: { kind: "tool" as const, name: "automation", operation: "failed" as const },
    };
  }
  const { getUserAutomation, deleteUserAutomation } = await import(
    "../userAutomations"
  );
  const existingById = new Map<number, { name: string }>();
  const missing: number[] = [];
  for (const id of ids) {
    const existing = await getUserAutomation(ctx.ownerId, id);
    if (existing) existingById.set(id, { name: existing.name });
    else missing.push(id);
  }
  if (missing.length) return automationNotFound(ctx, ids, missing);

  const deletedNames: string[] = [];
  for (const id of ids) {
    const deleted = await deleteUserAutomation(ctx.ownerId, id);
    if (!deleted) return automationNotFound(ctx, ids, [id]);
    deletedNames.push(existingById.get(id)?.name ?? `automation ${id}`);
  }
  return {
    ok: true,
    result:
      deletedNames.length === 1
        ? `Deleted “${deletedNames[0]}” (id ${ids[0]}). It will no longer run; this cannot be undone.`
        : `Deleted ${deletedNames.length} automations: ${deletedNames.join(", ")} (ids ${ids.join(", ")}). They will no longer run; this cannot be undone.`,
    action: {
      kind: "tool" as const,
      name: deletedNames[0]?.slice(0, 60) || "automation",
      operation: "deleted" as const,
    },
  };
}
