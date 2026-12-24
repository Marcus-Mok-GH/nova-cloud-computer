import { createHeartbeatJob, updateHeartbeatJob } from "../_core/heartbeat";
import { planAutomation } from "../automationPlanner";
import { recordScheduleClarification } from "../schedulingClarification";
import type { ToolCtx } from "./types";

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

/** Build and create one recurring automation from the exact current web message. */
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
  if (!ctx.channel || ctx.channel !== "web" || !ctx.scheduleSessionToken) {
    return {
      ok: false,
      result:
        "No automation was created: scheduling is available only from an authenticated, live Nova web-chat request. Ask the user to retry from the web chat.",
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }
  const timezone = ctx.scheduleTimezone;
  if (!timezone || !validTimezone(timezone)) {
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
  const fields = plan.scheduleCron.trim().split(/\s+/);
  if (
    fields.length !== 6 ||
    fields[0] !== "0" ||
    !fields.every(field => /^[0-9*,/-]+$/.test(field) && field.length <= 32)
  ) {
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
    setUserAutomationScheduleTask,
    updateUserAutomation,
  } = await import("../userAutomations");
  const automation = await createUserAutomation(ctx.ownerId, {
    name: plan.name,
    instructions: planningRequest,
    frequency: plan.frequency,
    scheduleCron: plan.scheduleCron,
    scheduleTimezone: timezone,
    executionPrompt: plan.executionPrompt,
    args: plan.args,
    definition: plan.definition,
  });

  let taskUid: string | undefined;
  try {
    const scheduled = await createHeartbeatJob(
      {
        name: `nova-user-automation-${automation.id}`,
        cron: plan.scheduleCron,
        path: "/api/scheduled/user-automation",
        method: "POST",
        description: `AI-created automation: ${plan.name}`,
      },
      ctx.scheduleSessionToken
    );
    taskUid = scheduled.taskUid;
    await setUserAutomationScheduleTask(ctx.ownerId, automation.id, taskUid);
    const enabled = await updateUserAutomation(ctx.ownerId, automation.id, {
      enabled: true,
    });
    if (!enabled) throw new Error("Nova could not enable the scheduled automation.");
    return {
      ok: true,
      result: `Created and enabled “${plan.name}” (${plan.scheduleHuman}, ${timezone}). The original request and any clarification answers were saved together.`,
      action: { kind: "tool" as const, name: plan.name, operation: "created" as const },
    };
  } catch (error) {
    if (taskUid) {
      await updateHeartbeatJob(taskUid, { enable: false }, ctx.scheduleSessionToken).catch(() => {});
    }
    await deleteUserAutomation(ctx.ownerId, automation.id).catch(() => {});
    return {
      ok: false,
      result:
        error instanceof Error
          ? `No automation was left enabled because schedule creation failed: ${error.message}`
          : "No automation was left enabled because schedule creation failed. Please try again.",
      action: { kind: "tool" as const, name: "schedule automation", operation: "failed" as const },
    };
  }
}
