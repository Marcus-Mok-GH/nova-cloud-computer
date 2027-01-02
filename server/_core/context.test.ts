import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, SEVEN_DAYS_MS, TEST_ACCOUNT_OPEN_ID } from "@shared/const";
import { decodeJwt, SignJWT } from "jose";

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
    oAuthServerUrl: "https://oauth.example.com",
    neonAuthJwksUrl: "",
    neonAuthIssuer: "",
    neonAuthAudience: "",
    neonAuthVerificationConfigs: [],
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

  it("keeps the canonical user when a legacy subject needs a sign-in refresh", async () => {
    const canonical = storedUser({
      id: 42, openId: "canonical-subject", name: "Member",
      email: "member@example.com", role: "user", lastSignedIn: new Date(0),
    });
    mocks.getUserByOpenId.mockResolvedValue(canonical);
    const { loadOrCreateUserFromIdentity } = await import("./context");
    const result = await loadOrCreateUserFromIdentity({
      openId: "legacy-subject", name: "Member", email: "member@example.com",
    }, undefined, { provisionWorkspace: false });

    expect(result && "user" in result && result.user).toBe(canonical);
    expect(mocks.adoptUserByEmail).not.toHaveBeenCalled();
    expect(mocks.upsertUser).toHaveBeenCalledTimes(1);
    expect(mocks.upsertUser).toHaveBeenCalledWith(expect.objectContaining({ openId: "canonical-subject" }));
    expect(mocks.getUserByOpenId.mock.calls).toEqual([["legacy-subject"], ["legacy-subject"]]);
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

describe("browser read context provisioning policy", () => {
  let ownerId = 100;

  beforeEach(() => {
    vi.resetAllMocks();
    // Each case gets a cold owner so the warm-instance cache cannot mask a call.
    ownerId += 1;
    mocks.getUserByOpenId.mockResolvedValue(storedUser({ id: ownerId, role: "developer" }));
    mocks.verifySession.mockResolvedValue({ openId: "open-1", name: "Marcus" });
    mocks.createSessionToken.mockResolvedValue("refreshed-token");
    mocks.ensureUserWorkspaceProvisioned.mockResolvedValue(undefined);
  });

  function options(path?: string) {
    const opts = sessionOptions() as Parameters<typeof createContext>[0];
    return { ...opts, req: { ...opts.req, path } as typeof opts.req };
  }

  it.each([
    [undefined, true],
    ["/auth.me", true],
    ["/workspace.get", true],
    ["/browser.frame", false],
    ["/browser.recording", false],
    ["/browser.frame,browser.recording", false],
    ["/browser.recording,browser.frame,browser.frame", false],
    ["/browser%2Eframe", false],
    ["/browser.frame%2Cbrowser.recording", false],
    ["/browser.frame%2Cauth.me", true],
    ["/browser%252Eframe", true],
    ["/browser.frame%252Cbrowser.recording", true],
    ["/browser.frame%", true],
    ["/browser.frame%2Cbrowser.recording%E0%A4%A", true],
    ["/browser.frame%2Fbrowser.recording", true],
    ["/prefix%/browser%2Eframe", false],
    ["/browser.frame,auth.me", true],
    ["/workspace.get,browser.recording", true],
    ["/browser.recording,unknown", true],
    ["/browser.frame,", true],
    ["/browser.frame/", true],
    ["/browser.frame/../auth.me", true],
    ["/prefix/browser.frame", false],
  ])("keeps cookie auth and refresh for %s (provision=%s)", async (path, provision) => {
    const opts = options(path as string | undefined);
    const ctx = await createContext(opts);

    expect(ctx.user?.id).toBe(ownerId);
    expect(mocks.verifySession).toHaveBeenCalledWith("session-token");
    expect(mocks.createSessionToken).toHaveBeenCalledWith("open-1", { expiresInMs: SEVEN_DAYS_MS, name: "Marcus" });
    expect(opts.res.cookie).toHaveBeenCalledWith(COOKIE_NAME, "refreshed-token", expect.objectContaining({ maxAge: SEVEN_DAYS_MS }));
    expect(mocks.ensureUserWorkspaceProvisioned.mock.calls).toEqual(provision ? [[ownerId]] : []);
  });

  it("does not mark a skipped owner as provisioned for later normal requests", async () => {
    await createContext(options("/browser.frame,browser.recording"));
    expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
    await createContext(options("/auth.me"));
    expect(mocks.ensureUserWorkspaceProvisioned).toHaveBeenCalledWith(ownerId);
  });

  it("preserves provisioning for direct identity loads by default", async () => {
    const { loadOrCreateUserFromIdentity } = await import("./context");
    await loadOrCreateUserFromIdentity({ openId: "open-1", email: SOLE_DEVELOPER_EMAIL, name: "Marcus" });
    expect(mocks.ensureUserWorkspaceProvisioned).toHaveBeenCalledWith(ownerId);
  });

  it.each(["/browser.frame", "/browser.recording", "/browser.frame,browser.recording"])("rejects an invalid cookie on %s", async path => {
    mocks.verifySession.mockResolvedValue(null);
    expect((await createContext(options(path))).user).toBeNull();
    expect(mocks.getUserByOpenId).not.toHaveBeenCalled();
    expect(mocks.createSessionToken).not.toHaveBeenCalled();
    expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
  });

  it("still refuses a banned cookie identity on browser reads", async () => {
    mocks.getUserByOpenId.mockResolvedValue(storedUser({ id: ownerId, bannedAt: new Date() }));
    expect(await createContext(options("/browser.frame"))).toMatchObject({ user: null, banned: true });
    expect(mocks.createSessionToken).not.toHaveBeenCalled();
    expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
  });
});

describe("test-account session epoch gate", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserByOpenId.mockResolvedValue(storedUser({ openId: TEST_ACCOUNT_OPEN_ID, email: null, name: "Test Account", role: "user", sessionEpoch: 7 }));
    mocks.ensureUserWorkspaceProvisioned.mockResolvedValue(undefined);
    mocks.createSessionToken.mockResolvedValue("refreshed-token");
  });

  afterEach(() => vi.useRealTimers());

  it("accepts a matching epoch and preserves it when refreshing the cookie", async () => {
    const { sdk } = await vi.importActual<typeof import("./sdk")>("./sdk");
    mocks.createSessionToken.mockImplementation(sdk.createSessionToken.bind(sdk));
    mocks.verifySession.mockResolvedValue({ openId: TEST_ACCOUNT_OPEN_ID, name: "Test Account", epoch: 7 });
    const opts = sessionOptions() as unknown as Parameters<typeof createContext>[0];

    const ctx = await createContext(opts);

    expect(ctx.user?.openId).toBe(TEST_ACCOUNT_OPEN_ID);
    expect(mocks.createSessionToken).toHaveBeenCalledWith(TEST_ACCOUNT_OPEN_ID, { expiresInMs: SEVEN_DAYS_MS, name: "Test Account", epoch: 7 });
    const token = vi.mocked(opts.res.cookie).mock.calls[0][1];
    expect(await sdk.verifySession(token)).toMatchObject({ epoch: 7 });
    // A second request with the refreshed cookie must remain authenticated.
    mocks.verifySession.mockResolvedValue(await sdk.verifySession(token));
    expect((await createContext(opts)).user?.openId).toBe(TEST_ACCOUNT_OPEN_ID);
  });

  it.each([6, undefined, "7", null, NaN])("rejects a stale or invalid epoch (%s)", async epoch => {
    mocks.verifySession.mockResolvedValue({ openId: TEST_ACCOUNT_OPEN_ID, name: "Test Account", epoch });
    expect((await createContext(sessionOptions())).user).toBeNull();
    expect(mocks.createSessionToken).not.toHaveBeenCalled();
    expect(mocks.upsertUser).not.toHaveBeenCalled();
  });

  it("rejects a missing epoch claim", async () => {
    mocks.verifySession.mockResolvedValue({ openId: TEST_ACCOUNT_OPEN_ID, name: "Test Account" });
    expect((await createContext(sessionOptions())).user).toBeNull();
  });

  it("rejects a missing test-account row without recreating it", async () => {
    mocks.verifySession.mockResolvedValue({ openId: TEST_ACCOUNT_OPEN_ID, name: "Test Account", epoch: 7 });
    mocks.getUserByOpenId.mockResolvedValue(null);
    expect((await createContext(sessionOptions())).user).toBeNull();
    expect(mocks.upsertUser).not.toHaveBeenCalled();
  });

  it("accepts a regular user without an epoch and keeps the refreshed token byte-identical", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T00:00:00Z"));
    const { sdk } = await vi.importActual<typeof import("./sdk")>("./sdk");
    mocks.createSessionToken.mockImplementation(sdk.createSessionToken.bind(sdk));
    mocks.verifySession.mockResolvedValue({ openId: "regular-user", name: "Regular User", epoch: undefined });
    mocks.getUserByOpenId.mockResolvedValue(storedUser({ openId: "regular-user", email: null, name: "Regular User", role: "user" }));
    const opts = sessionOptions() as unknown as Parameters<typeof createContext>[0];

    expect((await createContext(opts)).user?.openId).toBe("regular-user");

    expect(mocks.createSessionToken).toHaveBeenCalledWith("regular-user", { expiresInMs: SEVEN_DAYS_MS, name: "Regular User" });
    const token = vi.mocked(opts.res.cookie).mock.calls[0][1];
    expect(decodeJwt(token)).not.toHaveProperty("epoch");
    const legacyToken = await new SignJWT({ openId: "regular-user", appId: "nova", name: "Regular User" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setExpirationTime(Math.floor((Date.now() + SEVEN_DAYS_MS) / 1000))
      .sign(new TextEncoder().encode("test-cookie-secret"));
    expect(token).toBe(legacyToken);
  });
});
