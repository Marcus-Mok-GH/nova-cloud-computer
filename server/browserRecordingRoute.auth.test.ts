import type { Request, Response } from "express";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyJwt: vi.fn(),
  user: vi.fn(),
  workspace: vi.fn(),
  open: vi.fn(),
  cookieSession: vi.fn(),
}));
vi.mock("jose", async importOriginal => ({
  ...(await importOriginal<typeof import("jose")>()),
  jwtVerify: mocks.verifyJwt,
}));
vi.mock("./_core/env", () => ({
  ENV: {
    cookieSecret: "",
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
vi.mock("./_core/sdk", () => ({ sdk: { verifySession: mocks.cookieSession } }));
vi.mock("./db", () => ({
  getUserByOpenId: mocks.user,
  getOrCreateWorkspace: mocks.workspace,
  ensureUserWorkspaceProvisioned: async () => {},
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
function request(
  authorization: string | undefined = "Bearer existing-neon-jwt"
) {
  const headers = { authorization, range: "bytes=0-2" };
  return {
    path: "/api/browser/recording/" + id,
    method: "GET",
    params: { id },
    headers,
    header: (name: string) => headers[name as keyof typeof headers],
  } as unknown as Request;
}
function response() {
  return {
    setHeader: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    end: vi.fn(),
  } as unknown as Response;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifyJwt.mockResolvedValue({
    payload: { sub: owner.openId, email: owner.email, name: owner.name },
  });
  mocks.user.mockResolvedValue(owner);
  mocks.workspace.mockResolvedValue({ browserSandboxId: "owner-sandbox" });
  mocks.open.mockResolvedValue({
    size: 3,
    read: async () => Buffer.from([1, 2, 3]),
  });
});

it("accepts the same verified Neon Bearer identity as tRPC without a cookie", async () => {
  const req = request();
  const res = response();
  const trpc = await createContext({
    req: { ...req, path: "/browser.recording" } as Request,
    res,
  });
  expect(trpc.user?.id).toBe(17);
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
});

it("rejects an invalid Bearer session before recording access", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mocks.verifyJwt.mockRejectedValue(new Error("invalid signature"));
    const res = response();
    await createBrowserRecordingHandler()(request(), res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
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
});
