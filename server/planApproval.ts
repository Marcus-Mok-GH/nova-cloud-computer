import { createHash, randomUUID } from "node:crypto";
import { PLAN_APPROVAL_STATE_MESSAGE_PREFIX } from "@shared/const";
import {
  encodePlanApprovalState,
  type PlanApprovalState,
} from "@shared/planApproval";
import { appendChatMessageForUser } from "./db";

export function newPlanId(): string {
  return randomUUID();
}

export function planRevisionHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function recordPlanApprovalState(
  ownerId: number,
  chatId: string,
  state: PlanApprovalState
): Promise<void> {
  await appendChatMessageForUser(ownerId, {
    chatId,
    role: "assistant",
    content: encodePlanApprovalState(state),
  });
}

export { PLAN_APPROVAL_STATE_MESSAGE_PREFIX };
