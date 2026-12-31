import { beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, TEST_ACCOUNT_OPEN_ID } from "@shared/const";
import { ForbiddenError } from "@shared/_core/errors";
import type { Request } from "express";

const mocks = vi.hoisted(() => ({
  getUserByOpenId: vi.fn(),
  upsertUser: vi.fn(),
}));

vi.mock("../db", () => mocks);
vi.mock("./env", () => ({
  ENV: {
    appId: "test-app",
    cookieSecret: "sdk-test-session-secret",
    oAuthServerUrl: "https://oauth.example.com",
  },
}));

import { sdk } from "./sdk";

describe("authenticateRequest session epoch", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.upsertUser.mockResolvedValue(undefined);
  });

  function storedUser(openId: string) {
    const user = { openId, name: "Session User", email: null, sessionEpoch: 7 };
    mocks.getUserByOpenId.mockResolvedValue(user);
    return user;
  }

  async function sessionRequest(openId: string, epoch?: number) {
    const token = await sdk.createSessionToken(openId, { name: "Session User", epoch });
    return { headers: { cookie: COOKIE_NAME + "=" + token } } as Request;
  }

  it("rejects a test-account token with an epoch below the stored epoch", async () => {
    storedUser(TEST_ACCOUNT_OPEN_ID);
    const req = await sessionRequest(TEST_ACCOUNT_OPEN_ID, 6);

    await expect(sdk.authenticateRequest(req)).rejects.toEqual(ForbiddenError("Invalid session cookie"));
    expect(mocks.upsertUser).not.toHaveBeenCalled();
  });

  it("authenticates a test-account token with the current epoch", async () => {
    const user = storedUser(TEST_ACCOUNT_OPEN_ID);
    const req = await sessionRequest(TEST_ACCOUNT_OPEN_ID, 7);

    await expect(sdk.authenticateRequest(req)).resolves.toBe(user);
    expect(mocks.upsertUser).toHaveBeenCalledTimes(1);
  });

  it("rejects a test-account token without an epoch", async () => {
    storedUser(TEST_ACCOUNT_OPEN_ID);
    const req = await sessionRequest(TEST_ACCOUNT_OPEN_ID);

    await expect(sdk.authenticateRequest(req)).rejects.toEqual(ForbiddenError("Invalid session cookie"));
    expect(mocks.upsertUser).not.toHaveBeenCalled();
  });

  it("authenticates a regular-account token without an epoch", async () => {
    const user = storedUser("regular-user");
    const req = await sessionRequest("regular-user");

    await expect(sdk.authenticateRequest(req)).resolves.toBe(user);
    expect(mocks.upsertUser).toHaveBeenCalledTimes(1);
  });
});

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
