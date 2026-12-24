import { createHeartbeatJob, updateHeartbeatJob } from "../_core/heartbeat";
import { planAutomation } from "../automationPlanner";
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
        "No automation was created: request must exactly match the user's complete latest message. Ask the user to restate the full request, then pass that exact message unchanged.",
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

  const plan = await planAutomation(ctx.ownerId, request, timezone);
  if (plan.needsClarification) {
    return {
      ok: true,
      result: `No automation was created because a detail is ambiguous. Ask the user: ${plan.clarificationQuestion} Then ask them to restate the complete revised request in one message, and pass that message verbatim to schedule_automation.`,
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
    return {
      ok: false,
      result: "No automation was created because the generated schedule is invalid. Ask the user to clarify the timing.",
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
    instructions: request,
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
      result: `Created and enabled “${plan.name}” (${plan.scheduleHuman}, ${timezone}). The request was saved exactly as provided.`,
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
