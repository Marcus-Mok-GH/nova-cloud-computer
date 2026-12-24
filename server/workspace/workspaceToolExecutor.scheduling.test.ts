import { describe, expect, it, vi } from "vitest";

vi.mock("../workspaceTools/scheduling", () => ({
  toolScheduleAutomation: vi.fn(async (ctx: { args: { request: string } }) => ({
    ok: true,
    result: ctx.args.request,
  })),
}));

import { executeWorkspaceTool } from "./workspaceToolExecutor";
import { toolScheduleAutomation as scheduleTool } from "../workspaceTools/scheduling";

describe("schedule_automation executor routing", () => {
  it("routes the parsed verbatim request with the live web context", async () => {
    const request = "  Create a report every Monday at 9am.  ";
    const result = await executeWorkspaceTool(
      7,
      { folders: [], files: [] } as never,
      {
        id: "schedule-1",
        name: "schedule_automation",
        arguments: JSON.stringify({ request }),
      } as never,
      undefined,
      undefined,
      undefined,
      "web",
      undefined,
      "chat-1",
      undefined,
      undefined,
      {
        userMessage: request,
        timezone: "Asia/Tokyo",
        sessionToken: "ephemeral-session",
        clarification: {
          request: "Create a report",
          clarifications: [],
          question: "When should it run?",
        },
      }
    );

    expect(result).toMatchObject({ ok: true, result: request });
    expect(scheduleTool).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 7,
        args: { request },
        channel: "web",
        scheduleUserMessage: request,
        scheduleClarification: {
          request: "Create a report",
          clarifications: [],
          question: "When should it run?",
        },
        scheduleTimezone: "Asia/Tokyo",
        scheduleSessionToken: "ephemeral-session",
      })
    );
  });
});
