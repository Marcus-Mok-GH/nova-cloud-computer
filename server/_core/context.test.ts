import { beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME } from "@shared/const";

// The pinned developer address from shared/const.ts. Duplicated here so the test
// fails loudly if the constant and this fixture ever drift apart.
const SOLE_DEVELOPER_EMAIL = "mokmarcus068@gmail.com";

const mocks = vi.hoisted(() => ({
  getUserByOpenId: vi.fn(),
  upsertUser: vi.fn(),
  adoptUserByEmail: vi.fn(),
  ensureUserWorkspaceProvisioned: vi.fn(),
  verifySession: vi.fn(),
  createSessionToken: vi.fn(),
}));

vi.mock("../db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getUserByOpenId: mocks.getUserByOpenId,
  upsertUser: mocks.upsertUser,
  adoptUserByEmail: mocks.adoptUserByEmail,
  ensureUserWorkspaceProvisioned: mocks.ensureUserWorkspaceProvisioned,
}));

vi.mock("./sdk", () => ({
  sdk: {
    verifySession: mocks.verifySession,
    createSessionToken: mocks.createSessionToken,
  },
}));

vi.mock("./env", () => ({
  ENV: {
    cookieSecret: "test-cookie-secret",
    neonAuthJwksUrl: "",
    neonAuthIssuer: "",
    neonAuthAudience: "",
  },
}));

vi.mock("./cookies", () => ({ getSessionCookieOptions: () => ({}) }));

import { createContext } from "./context";

function sessionOptions() {
  return {
    req: {
      header: (name: string) =>
        name.toLowerCase() === "cookie" ? `${COOKIE_NAME}=session-token` : undefined,
      protocol: "https",
      headers: {},
    },
    res: { cookie: vi.fn() },
  } as never;
}

function storedUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    openId: "open-1",
    name: "Marcus",
    email: SOLE_DEVELOPER_EMAIL,
    loginMethod: "neon_email_otp",
    role: "admin",
    bannedAt: null,
    username: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
    ...overrides,
  };
}

describe("first-party session developer pin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifySession.mockResolvedValue({ openId: "open-1", name: "Marcus" });
    mocks.createSessionToken.mockResolvedValue("token");
    mocks.upsertUser.mockResolvedValue(undefined);
    mocks.ensureUserWorkspaceProvisioned.mockResolvedValue(undefined);
  });

  it("repairs a stale admin rank on the pinned developer address", async () => {
    mocks.getUserByOpenId.mockResolvedValue(storedUser({ role: "admin" }));

    const ctx = await createContext(sessionOptions());

    expect(mocks.upsertUser).toHaveBeenCalledTimes(1);
    expect(mocks.upsertUser).toHaveBeenCalledWith(
      expect.objectContaining({ openId: "open-1", email: SOLE_DEVELOPER_EMAIL })
    );
    expect(ctx.user?.role).toBe("developer");
  });

  it("leaves an already-correct developer rank alone", async () => {
    mocks.getUserByOpenId.mockResolvedValue(storedUser({ role: "developer" }));

    const ctx = await createContext(sessionOptions());

    expect(mocks.upsertUser).not.toHaveBeenCalled();
    expect(ctx.user?.role).toBe("developer");
  });

  it("does not touch the rank of a different account", async () => {
    mocks.getUserByOpenId.mockResolvedValue(
      storedUser({ email: "someone@example.com", role: "admin" })
    );

    const ctx = await createContext(sessionOptions());

    expect(mocks.upsertUser).not.toHaveBeenCalled();
    expect(ctx.user?.role).toBe("admin");
  });

  it("re-provisions a missing identity row from the signed session (cold standby)", async () => {
    mocks.verifySession.mockResolvedValue({ openId: "open-1", name: "Marcus" });
    mocks.getUserByOpenId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(storedUser({ email: null, role: "user" }));

    const ctx = await createContext(sessionOptions());

    // The row is re-created from the verified cookie - openId + name only;
    // the email is refilled by the next real sign-in.
    expect(mocks.upsertUser).toHaveBeenCalledTimes(1);
    expect(mocks.upsertUser).toHaveBeenCalledWith(
      expect.objectContaining({ openId: "open-1", name: "Marcus" })
    );
    const argument = mocks.upsertUser.mock.calls[0][0] as Record<string, unknown>;
    expect(argument.email).toBeUndefined();
    expect(ctx.user?.id).toBe(1);
  });
});

describe("loadOrCreateUserFromIdentity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.upsertUser.mockResolvedValue(undefined);
    mocks.adoptUserByEmail.mockResolvedValue(null);
    mocks.ensureUserWorkspaceProvisioned.mockResolvedValue(undefined);
  });

  it("refuses a first-time throwaway mailbox instead of creating a row", async () => {
    mocks.getUserByOpenId.mockResolvedValue(null);
    const { loadOrCreateUserFromIdentity } = await import("./context");
    const result = await loadOrCreateUserFromIdentity({
      openId: "new-open",
      email: "b4f05b@tenmin.app",
      name: "temp",
    });
    expect(result).toEqual({ disposableRejected: true });
    expect(mocks.upsertUser).not.toHaveBeenCalled();
  });

  it("lets an existing throwaway account keep its row", async () => {
    mocks.getUserByOpenId.mockResolvedValue(
      storedUser({ email: "b4f05b@tenmin.app", role: "user" })
    );
    const { loadOrCreateUserFromIdentity } = await import("./context");
    const result = await loadOrCreateUserFromIdentity({
      openId: "open-1",
      email: "b4f05b@tenmin.app",
      name: "temp",
    });
    expect(result && "user" in result && result.user.email).toBe("b4f05b@tenmin.app");
    expect(mocks.upsertUser).not.toHaveBeenCalled();
  });

  it("adopts an existing throwaway row onto a new subject instead of refusing", async () => {
    mocks.getUserByOpenId
      .mockResolvedValueOnce(null)
      .mockResolvedValue(storedUser({ email: "b4f05b@tenmin.app", role: "user", openId: "new-open" }));
    mocks.adoptUserByEmail.mockResolvedValue(1);
    const { loadOrCreateUserFromIdentity } = await import("./context");
    const result = await loadOrCreateUserFromIdentity({
      openId: "new-open",
      email: "b4f05b@tenmin.app",
      name: "temp",
    });
    expect(mocks.adoptUserByEmail).toHaveBeenCalledWith("b4f05b@tenmin.app", "new-open");
    expect(result).not.toEqual({ disposableRejected: true });
    expect(result && "user" in result && result.user.email).toBe("b4f05b@tenmin.app");
  });
});

describe("workspace provisioning check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifySession.mockResolvedValue({ openId: "open-1", name: "Marcus" });
    mocks.createSessionToken.mockResolvedValue("token");
    mocks.ensureUserWorkspaceProvisioned.mockResolvedValue(undefined);
  });

  it("runs once per warm instance instead of on every request", async () => {
    // A fresh owner id keeps this test independent of the ones above, whose
    // requests already provisioned owner 1.
    mocks.getUserByOpenId.mockResolvedValue(storedUser({ id: 2, role: "developer" }));

    await createContext(sessionOptions());
    await createContext(sessionOptions());
    await createContext(sessionOptions());

    await vi.waitFor(() =>
      expect(mocks.ensureUserWorkspaceProvisioned).toHaveBeenCalledTimes(1)
    );
    expect(mocks.ensureUserWorkspaceProvisioned).toHaveBeenCalledWith(2);
  });
});
