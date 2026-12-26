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

/**
 * The ready approval that is still in effect, if any: the latest ready row
 * that no later approval supersedes. A pending row never cancels it - a
 * pending row is written at the start of a turn, after a failed plan
 * write, or when a requested approval does not match the stored revision -
 * none of which says the stored plan stopped being approvable, so reading
 * it as "not ready" would lock the approval controls out for good. A ready
 * row does stop being usable once an approval has been recorded on top
 * of it, so an already-approved plan never resurfaces its controls on a
 * later turn that happens to find its file unchanged.
 */
export function latestEffectiveReadyPlanApprovalState(
  messages: Array<{ role: string; content: string }>
): Extract<PlanApprovalState, { status: "ready" }> | null {
  let ready: Extract<PlanApprovalState, { status: "ready" }> | null = null;
  let readyIndex = -1;
  let approvedIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const state = parsePlanApprovalState(messages[index].content);
    if (!state) continue;
    if (state.status === "approved") {
      if (approvedIndex === -1) approvedIndex = index;
      continue;
    }
    if (state.status === "ready" && readyIndex === -1) {
      ready = state;
      readyIndex = index;
    }
  }
  if (!ready) return null;
  if (approvedIndex !== -1 && approvedIndex > readyIndex) return null;
  return ready;
}

export function isPlanAwaitingApproval(
  state: PlanApprovalState | null
): boolean {
  return state?.status === "pending" || state?.status === "drafted" || state?.status === "ready";
}
