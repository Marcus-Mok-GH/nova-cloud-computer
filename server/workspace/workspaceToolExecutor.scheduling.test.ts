import { describe, expect, it, vi } from "vitest";

vi.mock("../workspaceTools/scheduling", () => ({
  toolScheduleAutomation: vi.fn(async (ctx: { args: { request: string } }) => ({
    ok: true,
    result: ctx.args.request,
  })),
  toolListAutomations: vi.fn(async () => ({ ok: true, result: "listed" })),
  toolEditAutomation: vi.fn(async (ctx: { args: { id: number } }) => ({
    ok: true,
    result: `edited ${ctx.args.id}`,
  })),
  toolDeleteAutomation: vi.fn(async (ctx: { args: { id?: number } }) => ({
    ok: true,
    result: `deleted ${ctx.args.id}`,
  })),
}));

import { executeWorkspaceTool } from "./workspaceToolExecutor";
import {
  toolDeleteAutomation as deleteTool,
  toolEditAutomation as editTool,
  toolListAutomations as listTool,
  toolScheduleAutomation as scheduleTool,
} from "../workspaceTools/scheduling";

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
      })
    );
  });

  it("routes list_automations with the live web context", async () => {
    const result = await executeWorkspaceTool(
      7,
      { folders: [], files: [] } as never,
      { id: "list-1", name: "list_automations", arguments: "{}" } as never,
      undefined,
      undefined,
      undefined,
      "web",
      undefined,
      "chat-1",
      undefined,
      undefined,
      { userMessage: "What automations do I have?", timezone: "Asia/Tokyo" }
    );
    expect(result).toMatchObject({ ok: true, result: "listed" });
    expect(listTool).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 7,
        channel: "web",
        scheduleUserMessage: "What automations do I have?",
        scheduleTimezone: "Asia/Tokyo",
      })
    );
  });

  it("routes edit_automation and delete_automation with their arguments", async () => {
    const editRequest = "Move the daily report to 6pm";
    const edited = await executeWorkspaceTool(
      7,
      { folders: [], files: [] } as never,
      {
        id: "edit-1",
        name: "edit_automation",
        arguments: JSON.stringify({ id: 42, request: editRequest }),
      } as never,
      undefined,
      undefined,
      undefined,
      "web",
      undefined,
      "chat-1",
      undefined,
      undefined,
      { userMessage: editRequest, timezone: "Asia/Tokyo" }
    );
    expect(edited).toMatchObject({ ok: true, result: "edited 42" });
    expect(editTool).toHaveBeenCalledWith(
      expect.objectContaining({
        args: { id: 42, request: editRequest },
        scheduleUserMessage: editRequest,
      })
    );

    const deleted = await executeWorkspaceTool(
      7,
      { folders: [], files: [] } as never,
      {
        id: "delete-1",
        name: "delete_automation",
        arguments: JSON.stringify({ id: 42 }),
      } as never,
      undefined,
      undefined,
      undefined,
      "web",
      undefined,
      "chat-1",
      undefined,
      undefined,
      { userMessage: "Delete the daily report", timezone: "Asia/Tokyo" }
    );
    expect(deleted).toMatchObject({ ok: true, result: "deleted 42" });
    expect(deleteTool).toHaveBeenCalledWith(
      expect.objectContaining({ args: { id: 42 } })
    );
  });
});
