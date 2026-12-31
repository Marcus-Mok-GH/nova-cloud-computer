import type { VercelRequest, VercelResponse } from "@vercel/node";
import express, { type Request } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, SEVEN_DAYS_MS, TEST_ACCOUNT_HANDLE, TEST_ACCOUNT_OPEN_ID } from "@shared/const";
import { parse } from "cookie";

const mocks = vi.hoisted(() => ({
  getOrCreateTestAccountUser: vi.fn(),
  rotateTestAccountSession: vi.fn(),
  ensureDatabaseSchema: vi.fn(),
  ensureChainSyncCaptureReady: vi.fn(),
  kickRunningProcessRecovery: vi.fn(),
  kickSchedulerTick: vi.fn(),
  kickChainSync: vi.fn(),
  app: vi.fn(),
}));
vi.mock("node:module", async importOriginal => {
  const actual = await importOriginal<typeof import("node:module")>();
  return { ...actual, createRequire: (url: string | URL) => {
    const require = actual.createRequire(url);
    return (path: string) => path.endsWith("/dist/server/app.cjs") ? mocks : require(path);
  } };
});
vi.mock("../server/db/users", () => mocks);
vi.mock("../server/db", () => ({}));
vi.mock("../server/_core/env", () => ({
  ENV: { appId: "test-app", cookieSecret: "test-account-secret", oAuthServerUrl: "https://oauth.example.com" },
}));

import handler, { handleTestAccountSignIn, needsDatabaseBootstrap } from "./[...path]";
import { getSessionCookieOptions } from "../server/_core/cookies";
import { sdk } from "../server/_core/sdk";

let nextIp = 0;
function request(body: unknown = { handle: TEST_ACCOUNT_HANDLE }, headers: Record<string, string> = {}) {
  return {
    method: "POST", body, headers,
    socket: { remoteAddress: "192.0.2." + ++nextIp },
  } as VercelRequest;
}
function response() {
  const headers: Record<string, unknown> = {};
  const res = {
    setHeader: vi.fn((name: string, value: unknown) => { headers[name.toLowerCase()] = value; }),
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return { res: res as unknown as VercelResponse, headers, status: res.status, json: res.json };
}

describe("test-account sign-in handler", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T00:00:00Z"));
    mocks.getOrCreateTestAccountUser.mockResolvedValue({ id: 42, name: "Test Account" });
    mocks.rotateTestAccountSession.mockResolvedValue(8);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([false, true])("mints the rotated epoch with the same Express cookie attributes (secure=%s)", async secure => {
    const req = request(JSON.stringify({ handle: " " + TEST_ACCOUNT_HANDLE + " " }), secure ? { "x-forwarded-proto": "https" } : {});
    const { res, headers, status, json } = response();
    await handleTestAccountSignIn(req, res);

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ ok: true });
    expect(headers["cache-control"]).toBe("no-store");
    expect(mocks.rotateTestAccountSession).toHaveBeenCalledWith(42);
    const cookie = headers["set-cookie"] as string;
    const token = parse(cookie)[COOKIE_NAME]!;
    expect(await sdk.verifySession(token)).toEqual({ openId: TEST_ACCOUNT_OPEN_ID, appId: "test-app", name: "Test Account", epoch: 8 });

    // Compare the entire serialized value with the real tRPC persistence API.
    const expressRes = Object.create(express.response);
    expressRes.req = req;
    expressRes.setHeader = vi.fn();
    expressRes.getHeader = vi.fn();
    expressRes.cookie(COOKIE_NAME, token, { ...getSessionCookieOptions(req as Request), maxAge: SEVEN_DAYS_MS });
    expect(expressRes.setHeader).toHaveBeenCalledWith("Set-Cookie", cookie);
  });

  it("uses the fallback account name", async () => {
    mocks.getOrCreateTestAccountUser.mockResolvedValue({ id: 42, name: null });
    const { res, headers } = response();
    await handleTestAccountSignIn(request(), res);
    expect(await sdk.verifySession(parse(headers["set-cookie"] as string)[COOKIE_NAME])).toMatchObject({ name: "Test Account", epoch: 8 });
  });

  it.each([{ handle: "JohnDoe1007" }, { handle: "someone" }, { handle: 7 }, {}, null, "{bad json"])("rejects unknown or malformed handles: %j", async body => {
    const { res, headers, status, json } = response();
    await handleTestAccountSignIn(request(body), res);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: "Unknown handle" });
    expect(headers["set-cookie"]).toBeUndefined();
    expect(mocks.getOrCreateTestAccountUser).not.toHaveBeenCalled();
  });

  it("limits all attempts per forwarded IP and allows attempts again after one minute", async () => {
    const req = request({ handle: "wrong" }, { "x-forwarded-for": "198.51.100.1, 10.0.0.1" });
    for (let attempt = 0; attempt < 10; attempt++) {
      const { res, status } = response();
      await handleTestAccountSignIn(req, res);
      expect(status).toHaveBeenCalledWith(400);
    }
    const limited = response();
    await handleTestAccountSignIn(request(undefined, req.headers as Record<string, string>), limited.res);
    expect(limited.status).toHaveBeenCalledWith(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(limited.headers["set-cookie"]).toBeUndefined();
    const otherIp = response();
    await handleTestAccountSignIn(request(), otherIp.res);
    expect(otherIp.status).toHaveBeenCalledWith(200);
    vi.advanceTimersByTime(60_000);
    const retried = response();
    await handleTestAccountSignIn(request(undefined, req.headers as Record<string, string>), retried.res);
    expect(retried.status).toHaveBeenCalledWith(200);
  });

  it("rejects non-POST methods", async () => {
    const req = request();
    req.method = "GET";
    const { res, headers, status } = response();
    await handleTestAccountSignIn(req, res);
    expect(status).toHaveBeenCalledWith(405);
    expect(headers.allow).toBe("POST");
    expect(mocks.rotateTestAccountSession).not.toHaveBeenCalled();
  });

  it.each([undefined, NaN])("does not mint a cookie if rotation returns %s", async epoch => {
    mocks.rotateTestAccountSession.mockResolvedValue(epoch);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { res, headers, status } = response();
      await handleTestAccountSignIn(request(), res);
      expect(status).toHaveBeenCalledWith(500);
      expect(headers["set-cookie"]).toBeUndefined();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("requires database bootstrap", () => {
    expect(needsDatabaseBootstrap("/api/test-account/sign-in")).toBe(true);
  });

  it.each([false, true])("dispatches locally after schema and capture bootstrap (catchall=%s)", async catchall => {
    vi.stubEnv("API_SERVICE_URL", "https://remote.example.com");
    const req = request();
    req.url = catchall ? "/api" : "/api/test-account/sign-in?source=test";
    req.query = catchall ? { path: ["test-account", "sign-in"] } : {};
    mocks.getOrCreateTestAccountUser.mockImplementation(async () => {
      expect(mocks.ensureDatabaseSchema).toHaveBeenCalledOnce();
      expect(mocks.ensureChainSyncCaptureReady).toHaveBeenCalledOnce();
      return { id: 42, name: "Test Account" };
    });
    const { res, status } = response();
    await handler(req, res);
    expect(status).toHaveBeenCalledWith(200);
    expect(mocks.app).not.toHaveBeenCalled();
  });
});
