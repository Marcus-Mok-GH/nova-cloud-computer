import { describe, expect, it } from "vitest";
import { PLAN_APPROVAL_STATE_MESSAGE_PREFIX } from "./const";
import { latestEffectiveReadyPlanApprovalState } from "./planApproval";

const state = (value: {
  status: "pending" | "drafted" | "ready" | "approved";
  planId?: string;
  revision?: string;
}) => ({
  content: `${PLAN_APPROVAL_STATE_MESSAGE_PREFIX}${JSON.stringify(value)}`,
});

const REV_A = "a".repeat(64);
const REV_B = "b".repeat(64);

describe("latestEffectiveReadyPlanApprovalState", () => {
  it("returns null when the ledger holds no ready row", () => {
    expect(latestEffectiveReadyPlanApprovalState([])).toBeNull();
    expect(
      latestEffectiveReadyPlanApprovalState([
        { role: "assistant", content: "Here is the plan." },
        state({ status: "pending", planId: "plan-00000001" }),
      ])
    ).toBeNull();
  });

  it("returns the latest ready row even when a later pending row exists", () => {
    const messages = [
      state({ status: "ready", planId: "plan-00000001", revision: REV_A }),
      state({ status: "pending", planId: "plan-00000001" }),
    ];
    expect(latestEffectiveReadyPlanApprovalState(messages)).toEqual({
      status: "ready",
      planId: "plan-00000001",
      revision: REV_A,
    });
  });

  it("returns null once an approval is recorded on top of the ready row", () => {
    const messages = [
      state({ status: "ready", planId: "plan-00000001", revision: REV_A }),
      state({ status: "approved", planId: "plan-00000001", revision: REV_A }),
    ];
    expect(latestEffectiveReadyPlanApprovalState(messages)).toBeNull();
  });

  it("keeps a ready row that follows the latest approval (a newer plan)", () => {
    const messages = [
      state({ status: "ready", planId: "plan-00000001", revision: REV_A }),
      state({ status: "approved", planId: "plan-00000001", revision: REV_A }),
      state({ status: "ready", planId: "plan-00000002", revision: REV_B }),
    ];
    expect(latestEffectiveReadyPlanApprovalState(messages)).toEqual({
      status: "ready",
      planId: "plan-00000002",
      revision: REV_B,
    });
  });

  it("treats ready rows older than the latest approval as superseded", () => {
    const messages = [
      state({ status: "ready", planId: "plan-00000001", revision: REV_A }),
      state({ status: "ready", planId: "plan-00000002", revision: REV_B }),
      state({ status: "approved", planId: "plan-00000001", revision: REV_A }),
    ];
    // The approval sits after both ready rows, so neither is offered again.
    expect(latestEffectiveReadyPlanApprovalState(messages)).toBeNull();
  });

  it("ignores rows that do not parse as plan approvals", () => {
    const messages = [
      state({ status: "ready", planId: "plan-00000001", revision: REV_A }),
      { role: "assistant", content: "__nova_plan_approval_v1__:{bad json" },
      { role: "assistant", content: "not a marker at all" },
    ];
    expect(latestEffectiveReadyPlanApprovalState(messages)).toEqual({
      status: "ready",
      planId: "plan-00000001",
      revision: REV_A,
    });
  });
});
