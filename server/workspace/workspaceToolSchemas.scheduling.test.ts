import { describe, expect, it } from "vitest";
import { WORKSPACE_TOOLS } from "./workspaceToolSchemas";

describe("schedule_automation tool schema", () => {
  it("requires only the complete verbatim request string", () => {
    const tool = WORKSPACE_TOOLS.find(
      candidate => candidate.function.name === "schedule_automation"
    );
    expect(tool).toBeDefined();
    expect(tool!.function.description).toContain("verbatim");
    expect(tool!.function.description).toContain("without asking for a separate final confirmation");
    expect(tool!.function.parameters).toMatchObject({
      type: "object",
      required: ["request"],
      additionalProperties: false,
      properties: { request: { type: "string" } },
    });
    expect(Object.keys((tool!.function.parameters as { properties: object }).properties)).toEqual([
      "request",
    ]);
  });

  it("declares list_automations with no required arguments", () => {
    const tool = WORKSPACE_TOOLS.find(
      candidate => candidate.function.name === "list_automations"
    );
    expect(tool).toBeDefined();
    expect(tool!.function.parameters).toMatchObject({
      type: "object",
      required: [],
      additionalProperties: false,
    });
  });

  it("declares edit_automation with an id and the verbatim request", () => {
    const tool = WORKSPACE_TOOLS.find(
      candidate => candidate.function.name === "edit_automation"
    );
    expect(tool).toBeDefined();
    expect(tool!.function.description).toContain("verbatim");
    expect(tool!.function.parameters).toMatchObject({
      type: "object",
      required: ["id", "request"],
      additionalProperties: false,
      properties: {
        id: { type: "number" },
        request: { type: "string" },
      },
    });
  });

  it("declares delete_automation accepting one id or several ids", () => {
    const tool = WORKSPACE_TOOLS.find(
      candidate => candidate.function.name === "delete_automation"
    );
    expect(tool).toBeDefined();
    expect(tool!.function.description).toContain("cannot be undone");
    expect(tool!.function.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "number" },
        ids: { type: "array", items: { type: "number" } },
      },
    });
  });
});
