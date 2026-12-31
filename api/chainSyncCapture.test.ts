import { describe, expect, it } from "vitest";
import { shouldAwaitChainSyncCapture } from "./[...path]";

describe("shouldAwaitChainSyncCapture", () => {
  const batch = "/api/trpc/auth.me,workspace.dashboard?batch=1";

  it.each(["GET", "HEAD"])(
    "lets %s queries proceed during capture setup",
    method => {
      expect(shouldAwaitChainSyncCapture(method, batch)).toBe(false);
      expect(shouldAwaitChainSyncCapture(method, "/api/health")).toBe(false);
    }
  );

  it.each(["POST", "PUT", "PATCH", "DELETE", undefined])(
    "waits for method %s",
    method => {
      expect(shouldAwaitChainSyncCapture(method, batch)).toBe(true);
    }
  );

  it.each([
    "/api/agent/schedule/tick?x=1",
    "/api/user-automations",
    "/api/workspace/files/42/preview",
    "/api/status/",
    "/api/speech?text=hello",
    "/api/v1/models",
    "/api/workspace/v1/files",
  ])("waits for GET and HEAD handlers that can write at %s", url => {
    expect(shouldAwaitChainSyncCapture("GET", url)).toBe(true);
    expect(shouldAwaitChainSyncCapture("HEAD", url)).toBe(true);
  });
});
