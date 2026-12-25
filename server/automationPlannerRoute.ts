import express from "express";
import { sdk } from "./_core/sdk";
import { planAutomation, planAutomationEdit } from "./automationPlanner";
import { isValidCron } from "./cron";
import { withWallClockSchedule } from "@shared/automationSchedule";
import {
  createUserAutomation,
  deleteUserAutomation,
  getUserAutomation,
  updateUserAutomation,
} from "./userAutomations";

export const automationPlannerRouter = express.Router();

const APPROVAL_CLARIFICATION =
  "Nova marked this as needing your approval before it can run - it may be destructive, irreversible, or depend on something Nova cannot reach - so nothing was scheduled. Describe a safer version, or approve the risky steps in chat first.";

function validatePrompt(
  res: express.Response,
  prompt: unknown,
  tooShortMessage: string
): prompt is string {
  if (typeof prompt !== "string" || prompt.trim().length < 3) {
    res.status(400).json({ error: tooShortMessage });
    return false;
  }
  if (prompt.length > 8000) {
    res
      .status(400)
      .json({
        error:
          "That automation request is too long. Keep it under 8,000 characters.",
      });
    return false;
  }
  return true;
}

automationPlannerRouter.post("/api/user-automations/plan", async (req, res) => {
  try {
    const user = await sdk.authenticateRequest(req);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const prompt = req.body?.prompt;
    const timezone =
      typeof req.body?.timezone === "string" ? req.body.timezone : "UTC";
    if (
      !validatePrompt(
        res,
        prompt,
        "Tell Nova what you want the automation to do."
      )
    )
      return;
    const plan = await planAutomation(user.id, prompt, timezone);
    if (plan.needsClarification)
      return res
        .status(200)
        .json({
          created: false,
          plan,
          clarification: plan.clarificationQuestion,
        });
    // Same gate the chat scheduling tool applies: a plan the compiler marked
    // as needing approval must not quietly become a live schedule just
    // because it arrived through the composer instead of chat.
    if (plan.definition.requiresApproval === true)
      return res
        .status(200)
        .json({
          created: false,
          blocked: true,
          plan,
          clarification: APPROVAL_CLARIFICATION,
        });
    // The evaluator's own check, not a regex: a syntactically valid but
    // out-of-range field (0 60 9 * * *) would enable a row that never runs.
    if (!isValidCron(plan.scheduleCron))
      return res
        .status(422)
        .json({
          error:
            "Nova generated an invalid schedule. Please make the timing more explicit and try again.",
        });
    const created = await createUserAutomation(user.id, {
      name: plan.name,
      instructions: plan.instructions || prompt.trim(),
      frequency: plan.frequency,
      scheduleCron: plan.scheduleCron,
      scheduleTimezone: plan.scheduleTimezone,
      executionPrompt: plan.executionPrompt,
      args: plan.args,
      definition: withWallClockSchedule(plan.definition),
    });
    try {
      // The row itself is the schedule: the server-side scheduler picks it up on
      // its next tick, so no external job or session cookie is needed here.
      const enabled = await updateUserAutomation(user.id, created.id, {
        enabled: true,
      });
      return res
        .status(201)
        .json({ created: true, automation: enabled ?? created, plan });
    } catch (scheduleError) {
      await deleteUserAutomation(user.id, created.id).catch(() => {});
      throw scheduleError;
    }
  } catch (error) {
    console.error("Automation planning failed", error);
    return res
      .status(422)
      .json({
        error:
          error instanceof Error
            ? error.message
            : "Nova could not understand that automation request.",
      });
  }
});

/**
 * Compiles a natural-language edit to one existing automation into a revised
 * plan. This endpoint never writes: the client previews the plan against the
 * row it has and applies it through PATCH only after the user confirms.
 */
automationPlannerRouter.post(
  "/api/user-automations/:id/edit-plan",
  async (req, res) => {
    try {
      const user = await sdk.authenticateRequest(req);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0)
        return res.status(400).json({ error: "Invalid automation." });
      const existing = await getUserAutomation(user.id, id);
      if (!existing)
        return res.status(404).json({ error: "Automation not found." });
      const prompt = req.body?.prompt;
      if (
        !validatePrompt(res, prompt, "Tell Nova what change you want to make.")
      )
        return;
      const timezone =
        typeof req.body?.timezone === "string"
          ? req.body.timezone
          : (existing.scheduleTimezone ?? "UTC");
      const plan = await planAutomationEdit(
        user.id,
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
        prompt,
        timezone
      );
      if (plan.needsClarification)
        return res
          .status(200)
          .json({
            edited: false,
            plan,
            clarification: plan.clarificationQuestion,
          });
      if (plan.definition.requiresApproval === true)
        return res
          .status(200)
          .json({
            edited: false,
            blocked: true,
            plan,
            clarification: APPROVAL_CLARIFICATION,
          });
      if (!isValidCron(plan.scheduleCron))
        return res
          .status(422)
          .json({
            error:
              "Nova generated an invalid schedule. Please make the timing more explicit and try again.",
          });
      return res
        .status(200)
        .json({ edited: true, plan, currentUpdatedAt: existing.updatedAt });
    } catch (error) {
      console.error("Automation edit planning failed", error);
      return res
        .status(422)
        .json({
          error:
            error instanceof Error
              ? error.message
              : "Nova could not understand that change request.",
        });
    }
  }
);
