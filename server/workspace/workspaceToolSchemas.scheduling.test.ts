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
});
