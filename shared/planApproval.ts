import { PLAN_APPROVAL_STATE_MESSAGE_PREFIX } from "./const";

export type PlanApprovalState =
  | { status: "pending"; planId: string }
  | { status: "drafted"; planId: string; revision: string }
  | { status: "ready"; planId: string; revision: string }
  | { status: "approved"; planId: string; revision: string };

const PLAN_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const PLAN_REVISION_PATTERN = /^[a-f0-9]{64}$/;

export function encodePlanApprovalState(state: PlanApprovalState): string {
  return `${PLAN_APPROVAL_STATE_MESSAGE_PREFIX}${JSON.stringify(state)}`;
}

export function parsePlanApprovalState(content: unknown): PlanApprovalState | null {
  if (typeof content !== "string" || !content.startsWith(PLAN_APPROVAL_STATE_MESSAGE_PREFIX))
    return null;
  try {
    const value = JSON.parse(content.slice(PLAN_APPROVAL_STATE_MESSAGE_PREFIX.length)) as Record<string, unknown>;
    if (
      typeof value.planId !== "string" ||
      !PLAN_ID_PATTERN.test(value.planId)
    ) return null;
    if (value.status === "pending") return { status: "pending", planId: value.planId };
    if (
      (value.status === "drafted" || value.status === "ready" || value.status === "approved") &&
      typeof value.revision === "string" &&
      PLAN_REVISION_PATTERN.test(value.revision)
    ) return { status: value.status, planId: value.planId, revision: value.revision };
    return null;
  } catch {
    return null;
  }
}

export function latestPlanApprovalState(
  messages: Array<{ role: string; content: string }>
): PlanApprovalState | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const state = parsePlanApprovalState(messages[index].content);
    if (state) return state;
  }
  return null;
}

export function isPlanAwaitingApproval(
  state: PlanApprovalState | null
): boolean {
  return state?.status === "pending" || state?.status === "drafted" || state?.status === "ready";
}
