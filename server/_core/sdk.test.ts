import { describe, expect, it, vi } from "vitest";
import { TEST_ACCOUNT_OPEN_ID } from "@shared/const";

vi.mock("../db", () => ({}));
vi.mock("./env", () => ({
  ENV: {
    appId: "test-app",
    cookieSecret: "sdk-test-session-secret",
    oAuthServerUrl: "https://oauth.example.com",
  },
}));

import { sdk } from "./sdk";

describe("session epoch claims", () => {
  it.each([0, 7])(
    "round-trips epoch %i through createSessionToken",
    async epoch => {
      const token = await sdk.createSessionToken(TEST_ACCOUNT_OPEN_ID, {
        name: "Test Account",
        epoch,
      });
      await expect(sdk.verifySession(token)).resolves.toEqual({
        openId: TEST_ACCOUNT_OPEN_ID,
        appId: "test-app",
        name: "Test Account",
        epoch,
      });
    }
  );

  it("keeps tokens without an epoch compatible", async () => {
    const token = await sdk.createSessionToken("regular-user", {
      name: "Regular User",
    });
    await expect(sdk.verifySession(token)).resolves.toEqual({
      openId: "regular-user",
      appId: "test-app",
      name: "Regular User",
      epoch: undefined,
    });
  });

  it("round-trips an epoch passed directly to signSession", async () => {
    const token = await sdk.signSession({
      openId: TEST_ACCOUNT_OPEN_ID,
      appId: "app",
      name: "Test Account",
      epoch: 3,
    });
    expect(await sdk.verifySession(token)).toMatchObject({ epoch: 3 });
  });

  it.each(["openId", "appId", "name"] as const)(
    "still rejects a missing %s",
    async field => {
      const token = await sdk.signSession({
        openId: TEST_ACCOUNT_OPEN_ID,
        appId: "app",
        name: "Test Account",
        epoch: 3,
        [field]: "",
      });
      await expect(sdk.verifySession(token)).resolves.toBeNull();
    }
  );
});
