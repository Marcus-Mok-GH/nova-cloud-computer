import express from "express";
import { sdk } from "./_core/sdk";
import { planAutomation } from "./automationPlanner";
import { isValidCron } from "./cron";
import { createUserAutomation, deleteUserAutomation, updateUserAutomation } from "./userAutomations";

export const automationPlannerRouter = express.Router();

automationPlannerRouter.post("/api/user-automations/plan", async (req, res) => {
  try {
    const user = await sdk.authenticateRequest(req); if (!user) return res.status(401).json({ error: "Unauthorized" });
    const prompt = req.body?.prompt; const timezone = typeof req.body?.timezone === "string" ? req.body.timezone : "UTC";
    if (typeof prompt !== "string" || prompt.trim().length < 3) return res.status(400).json({ error: "Tell Nova what you want the automation to do." });
    if (prompt.length > 8000) return res.status(400).json({ error: "That automation request is too long. Keep it under 8,000 characters." });
    const plan = await planAutomation(user.id, prompt, timezone);
    if (plan.needsClarification) return res.status(200).json({ created: false, plan, clarification: plan.clarificationQuestion });
    // The evaluator's own check, not a regex: a syntactically valid but
    // out-of-range field (0 60 9 * * *) would enable a row that never runs.
    if (!isValidCron(plan.scheduleCron)) return res.status(422).json({ error: "Nova generated an invalid schedule. Please make the timing more explicit and try again." });
    const created = await createUserAutomation(user.id, { name: plan.name, instructions: prompt.trim(), frequency: plan.frequency, scheduleCron: plan.scheduleCron, scheduleTimezone: plan.scheduleTimezone, executionPrompt: plan.executionPrompt, args: plan.args, definition: plan.definition });
    try {
      // The row itself is the schedule: the server-side scheduler picks it up on
      // its next tick, so no external job or session cookie is needed here.
      const enabled = await updateUserAutomation(user.id, created.id, { enabled: true });
      return res.status(201).json({ created: true, automation: enabled ?? created, plan });
    } catch (scheduleError) { await deleteUserAutomation(user.id, created.id).catch(() => {}); throw scheduleError; }
  } catch (error) { console.error("Automation planning failed", error); return res.status(422).json({ error: error instanceof Error ? error.message : "Nova could not understand that automation request." }); }
});
