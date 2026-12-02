/**
 * The SDK's `authenticateRequest` is a second door into account creation. It
 * must apply the same throwaway-mailbox refusal as the tRPC context, or a
 * disposable address reaches a Nova row through any REST route that uses it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getUserByOpenId: vi.fn(async (): Promise<unknown> => null),
  adoptUserByEmail: vi.fn(async () => null),
  upsertUser: vi.fn(async () => undefined),
}));

vi.mock("../db", () => db);

const verifySession = vi.hoisted(() => vi.fn(async () => ({ openId: "sub-1", appId: "app", name: "temp" })));
const getUserInfoWithJwt = vi.hoisted(() =>
  vi.fn(async () => ({ openId: "sub-1", name: "temp", email: "b4f05b@tenmin.app" }))
);

const { sdk } = await import("./sdk");

beforeEach(() => {
  vi.clearAllMocks();
  db.getUserByOpenId.mockResolvedValue(null);
  db.adoptUserByEmail.mockResolvedValue(null);
  db.upsertUser.mockResolvedValue(undefined);
  vi.spyOn(sdk, "verifySession").mockImplementation(verifySession as never);
  vi.spyOn(sdk, "getUserInfoWithJwt").mockImplementation(getUserInfoWithJwt as never);
});

describe("sdk.authenticateRequest throwaway-mailbox refusal", () => {
  it("refuses to create a row for a first-time disposable address", async () => {
    const request = { headers: { cookie: "app_session_id=token" } } as never;
    await expect(sdk.authenticateRequest(request)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(db.upsertUser).not.toHaveBeenCalled();
  });

  it("keeps an existing disposable account signed in", async () => {
    db.getUserByOpenId.mockResolvedValue({
      id: 14,
      openId: "sub-1",
      email: "b4f05b@tenmin.app",
      role: "user",
    });
    const request = { headers: { cookie: "app_session_id=token" } } as never;
    await expect(sdk.authenticateRequest(request)).resolves.toMatchObject({ id: 14 });
  });

  it("creates a row for a lasting address", async () => {
    getUserInfoWithJwt.mockResolvedValueOnce({
      openId: "sub-2",
      name: "Marcus",
      email: "marcus@example.com",
    });
    db.getUserByOpenId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 5, openId: "sub-2", email: "marcus@example.com", role: "user" });
    const request = { headers: { cookie: "app_session_id=token" } } as never;
    await expect(sdk.authenticateRequest(request)).resolves.toMatchObject({ id: 5 });
    expect(db.upsertUser).toHaveBeenCalled();
  });
});
