import { describe, expect, it, vi } from "vitest";
import { SCHEDULE_CLARIFICATION_MESSAGE_PREFIX } from "@shared/const";

const appendChatMessageForUser = vi.fn();
vi.mock("./db/chats", () => ({ appendChatMessageForUser }));

const {
  applicableScheduleClarification,
  recordScheduleClarification,
} = await import("./schedulingClarification");

const state = {
  request: "Create a daily report",
  clarifications: ["Weekdays"],
  question: "What time should it run?",
};
const marker = `${SCHEDULE_CLARIFICATION_MESSAGE_PREFIX}${JSON.stringify(state)}`;

describe("schedule clarification state", () => {
  it("applies only to the immediate next user message after the marker", () => {
    const messages = [
      { role: "user", content: "Create a daily report" },
      { role: "assistant", content: marker },
      { role: "assistant", content: "What time should it run?" },
      { role: "user", content: "Weekdays" },
    ];
    expect(applicableScheduleClarification(messages, "Weekdays")).toEqual(state);
  });

  it("does not reuse a clarification after an unrelated turn has passed", () => {
    const messages = [
      { role: "user", content: "Create a daily report" },
      { role: "assistant", content: marker },
      { role: "assistant", content: "What time should it run?" },
      { role: "user", content: "What is the weather?" },
      { role: "assistant", content: "I cannot check that here." },
      { role: "user", content: "Create a weekly digest" },
    ];
    expect(
      applicableScheduleClarification(messages, "Create a weekly digest")
    ).toBeUndefined();
  });

  it("matches the persisted trimmed form of a raw clarification reply", () => {
    const messages = [
      { role: "assistant", content: marker },
      { role: "user", content: "Weekdays" },
    ];
    expect(
      applicableScheduleClarification(messages, "  Weekdays\n")
    ).toEqual(state);
  });

  it("rejects a persisted clarification that differs beyond surrounding whitespace", () => {
    const messages = [
      { role: "assistant", content: marker },
      { role: "user", content: "Weekdays" },
    ];
    expect(applicableScheduleClarification(messages, "weekdays")).toBeUndefined();
  });

  it("ignores malformed state instead of recovering older scheduling context", () => {
    const messages = [
      { role: "assistant", content: marker },
      {
        role: "assistant",
        content: `${SCHEDULE_CLARIFICATION_MESSAGE_PREFIX}{broken`,
      },
      { role: "user", content: "Weekdays" },
    ];
    expect(applicableScheduleClarification(messages, "Weekdays")).toBeUndefined();
  });

  it("does not treat a user-authored marker-shaped message as saved state", () => {
    const messages = [
      { role: "user", content: marker },
      { role: "user", content: "Weekdays" },
    ];
    expect(applicableScheduleClarification(messages, "Weekdays")).toBeUndefined();
  });

  it("persists state as a hidden assistant ledger marker", async () => {
    await recordScheduleClarification(7, "chat-1", state);
    expect(appendChatMessageForUser).toHaveBeenCalledWith(7, {
      chatId: "chat-1",
      role: "assistant",
      content: marker,
    });
  });
});
