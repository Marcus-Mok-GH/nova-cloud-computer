import type { Request, Response } from "express";
import { COOKIE_NAME, SEVEN_DAYS_MS } from "@shared/const";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyJwt: vi.fn(),
  user: vi.fn(),
  workspace: vi.fn(),
  provisionWorkspace: vi.fn(),
  open: vi.fn(),
  cookieSession: vi.fn(),
  createSessionToken: vi.fn(),
  ensureUserWorkspaceProvisioned: vi.fn(),
}));
vi.mock("jose", async importOriginal => ({
  ...(await importOriginal<typeof import("jose")>()),
  jwtVerify: mocks.verifyJwt,
}));
vi.mock("./_core/env", () => ({
  ENV: {
    cookieSecret: "test-cookie-secret",
    neonAuthVerificationConfigs: [
      {
        baseUrl: "https://auth.example.test",
        issuer: "https://auth.example.test",
        audience: "nova",
        jwksUrl: "https://auth.example.test/.well-known/jwks.json",
      },
    ],
  },
}));
vi.mock("./_core/sdk", () => ({ sdk: { verifySession: mocks.cookieSession, createSessionToken: mocks.createSessionToken } }));
vi.mock("./db", () => ({
  getUserByOpenId: mocks.user,
  getOrCreateWorkspace: mocks.provisionWorkspace,
  getStoredWorkspaceBrowserSandboxId: mocks.workspace,
  ensureUserWorkspaceProvisioned: mocks.ensureUserWorkspaceProvisioned,
  adoptUserByEmail: vi.fn(),
  upsertUser: vi.fn(),
}));
vi.mock("./e2b", () => ({ getE2BClient: () => ({}) }));
vi.mock("./desktopBrowser", () => ({
  MAX_RECORDING_CHUNK_BYTES: 1024 * 1024,
  openDesktopRecording: mocks.open,
}));

import { createBrowserRecordingHandler } from "./browserRecordingRoute";
import { createContext } from "./_core/context";

const id = "12345678-1234-4234-8234-123456789abc";
const owner = {
  id: 17,
  openId: "neon-owner",
  email: "owner@example.test",
  name: "Owner",
  lastSignedIn: new Date(),
};
let nextOwnerId = 200;
function request(
  authorization: string | undefined = "Bearer existing-neon-jwt",
  method = "GET"
) {
  const headers = { authorization, range: "bytes=0-2" };
  return {
    path: "/api/browser/recording/" + id,
    method,
    params: { id },
    headers,
    header: (name: string) => headers[name as keyof typeof headers],
  } as unknown as Request;
}
function response() {
  return {
    cookie: vi.fn(),
    setHeader: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    end: vi.fn(),
  } as unknown as Response;
}
beforeEach(() => {
  vi.resetAllMocks();
  owner.id = ++nextOwnerId;
  mocks.ensureUserWorkspaceProvisioned.mockResolvedValue(undefined);
  mocks.createSessionToken.mockResolvedValue("refreshed-token");
  mocks.verifyJwt.mockResolvedValue({
    payload: { sub: owner.openId, email: owner.email, name: owner.name },
  });
  mocks.user.mockResolvedValue(owner);
  mocks.workspace.mockResolvedValue("owner-sandbox");
  mocks.open.mockResolvedValue({
    size: 3,
    read: async () => Buffer.from([1, 2, 3]),
  });
});

afterEach(() => {
  expect(mocks.provisionWorkspace).not.toHaveBeenCalled();
});

it("accepts the same verified Neon Bearer identity as tRPC without a cookie", async () => {
  const req = request();
  const res = response();
  const trpc = await createContext({
    req: { ...req, path: "/browser.recording" } as Request,
    res,
  });
  expect(trpc.user?.id).toBe(owner.id);
  await createBrowserRecordingHandler()(req, res, vi.fn());
  expect(mocks.verifyJwt).toHaveBeenCalledWith(
    "existing-neon-jwt",
    expect.any(Function),
    {
      issuer: "https://auth.example.test",
      audience: "nova",
    }
  );
  expect(mocks.cookieSession).not.toHaveBeenCalled();
  expect(mocks.workspace).toHaveBeenCalledWith(trpc.user!.id);
  expect(mocks.open).toHaveBeenCalledWith({
    client: {},
    sandboxId: "owner-sandbox",
    id,
  });
  expect(res.status).toHaveBeenCalledWith(206);
  expect(res.end).toHaveBeenCalledWith(Buffer.from([1, 2, 3]));
  expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
});

it.each([
  ["GET", "bearer"],
  ["HEAD", "bearer"],
  ["GET", "cookie"],
  ["HEAD", "cookie"],
])("authenticates Express %s via %s without provisioning and refreshes the cookie", async (method, auth) => {
  const req = request("Bearer existing-neon-jwt", method);
  if (auth === "cookie") {
    delete req.headers.authorization;
    req.headers.cookie = COOKIE_NAME + "=first-party-token";
    mocks.cookieSession.mockResolvedValue({ openId: owner.openId, name: owner.name });
  }
  const res = response();
  await createBrowserRecordingHandler()(req, res, vi.fn());

  expect(res.status).toHaveBeenCalledWith(206);
  expect(mocks.workspace).toHaveBeenCalledWith(owner.id);
  expect(mocks.open).toHaveBeenCalledWith({ client: {}, sandboxId: "owner-sandbox", id });
  expect(res.end).toHaveBeenCalledWith(method === "HEAD" ? undefined : Buffer.from([1, 2, 3]));
  expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
  expect(mocks.createSessionToken).toHaveBeenCalledWith(owner.openId, { expiresInMs: SEVEN_DAYS_MS, name: owner.name });
  expect(res.cookie).toHaveBeenCalledWith(COOKIE_NAME, "refreshed-token", expect.objectContaining({ maxAge: SEVEN_DAYS_MS }));
  if (auth === "cookie") {
    expect(mocks.verifyJwt).not.toHaveBeenCalled();
    expect(mocks.cookieSession).toHaveBeenCalledWith("first-party-token");
  } else {
    expect(mocks.verifyJwt).toHaveBeenCalledOnce();
    expect(mocks.cookieSession).not.toHaveBeenCalled();
  }
});

it.each([
  ["/auth.me", true],
  ["/browser.frame", false],
  ["/browser.recording", false],
  ["/browser.frame,browser.recording", false],
  ["/browser.recording,browser.recording", false],
  ["/browser.frame,auth.me", true],
  ["/workspace.get,browser.recording", true],
])("keeps Bearer context authentication and refresh for %s (provision=%s)", async (path, provision) => {
  const req = { ...request(), path } as Request;
  const res = response();
  expect((await createContext({ req, res })).user?.id).toBe(owner.id);
  expect(mocks.verifyJwt).toHaveBeenCalledOnce();
  expect(res.cookie).toHaveBeenCalledOnce();
  expect(mocks.ensureUserWorkspaceProvisioned.mock.calls).toEqual(provision ? [[owner.id]] : []);
});

it.each(["GET", "HEAD"])("rejects an invalid cookie on Express %s before recording access", async method => {
  const req = request("", method);
  req.headers.cookie = COOKIE_NAME + "=invalid-cookie";
  mocks.cookieSession.mockResolvedValue(null);
  const res = response();
  await createBrowserRecordingHandler()(req, res, vi.fn());
  expect(res.status).toHaveBeenCalledWith(401);
  expect(mocks.cookieSession).toHaveBeenCalledWith("invalid-cookie");
  expect(mocks.workspace).not.toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
  expect(res.cookie).not.toHaveBeenCalled();
  expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
});

it.each(["GET", "HEAD"])("rejects an invalid Bearer session on %s before recording access", async method => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mocks.verifyJwt.mockRejectedValue(new Error("invalid signature"));
    const res = response();
    await createBrowserRecordingHandler()(request("Bearer invalid", method), res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
    expect(res.cookie).not.toHaveBeenCalled();
    expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it("rejects a banned Bearer identity before workspace access", async () => {
  mocks.user.mockResolvedValue({ ...owner, bannedAt: new Date() });
  const res = response();
  await createBrowserRecordingHandler()(request(), res, vi.fn());
  expect(res.status).toHaveBeenCalledWith(403);
  expect(mocks.workspace).not.toHaveBeenCalled();
  expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
});

it("rejects a new disposable Bearer identity before workspace access", async () => {
  mocks.user.mockResolvedValue(null);
  mocks.verifyJwt.mockResolvedValue({
    payload: { sub: "new-owner", email: "new@tenmin.app" },
  });
  const res = response();
  await createBrowserRecordingHandler()(request(), res, vi.fn());
  expect(res.status).toHaveBeenCalledWith(403);
  expect(mocks.workspace).not.toHaveBeenCalled();
  expect(mocks.ensureUserWorkspaceProvisioned).not.toHaveBeenCalled();
});
