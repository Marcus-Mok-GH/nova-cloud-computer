import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@shared/_core/errors";

const {
  workspace,
  provisionWorkspace,
  getClient,
  openRecording,
  read,
  context,
} = vi.hoisted(() => ({
  context: vi.fn(),
  workspace: vi.fn(),
  provisionWorkspace: vi.fn(),
  getClient: vi.fn(),
  openRecording: vi.fn(),
  read: vi.fn(),
}));
vi.mock("./db", () => ({
  getOrCreateWorkspace: provisionWorkspace,
  getStoredWorkspaceBrowserSandboxId: workspace,
}));
vi.mock("./_core/context", () => ({ createContext: context }));
vi.mock("./e2b", () => ({ getE2BClient: getClient }));
vi.mock("./desktopBrowser", () => ({
  MAX_RECORDING_CHUNK_BYTES: 1024 * 1024,
  openDesktopRecording: openRecording,
}));
import {
  createBrowserRecordingHandler,
  parseRecordingRange,
} from "./browserRecordingRoute";

const id = "12345678-1234-4234-8234-123456789abc";
const cap = 1024 * 1024;
const client = {};
const authenticate = vi.fn();

function response() {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, unknown>,
    payload: undefined as unknown,
    setHeader(name: string, value: unknown) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.payload = payload;
      return res;
    },
    end(payload?: unknown) {
      res.payload = payload;
      return res;
    },
  };
  return res;
}

async function request(
  range?: string,
  recordingId = id,
  method = "GET",
  useContext = false
) {
  const res = response();
  const req = {
    method,
    params: { id: recordingId },
    headers: {
      authorization: "Bearer neon-session",
      ...(range === undefined ? {} : { range }),
    },
    query: { sandboxId: "victim", path: "/etc/passwd" },
  } as unknown as Request;
  await createBrowserRecordingHandler(useContext ? undefined : authenticate)(
    req,
    res as unknown as Response,
    vi.fn()
  );
  return res;
}

beforeEach(() => {
  vi.resetAllMocks();
  authenticate.mockResolvedValue({ id: 1 });
  workspace.mockImplementation(async owner => "desktop-" + owner);
  getClient.mockReturnValue(client);
  read.mockImplementation(async (start, end) =>
    Buffer.alloc(end - start + 1, 7)
  );
  openRecording.mockResolvedValue({ size: 3 * cap, read });
});

afterEach(() => {
  expect(provisionWorkspace).not.toHaveBeenCalled();
});

describe("strict recording ranges", () => {
  it.each([
    ["bytes=0-0", 10, { start: 0, end: 0 }],
    ["bytes=3-7", 10, { start: 3, end: 7 }],
    ["bytes=8-", 10, { start: 8, end: 9 }],
    ["bytes=8-999", 10, { start: 8, end: 9 }],
    ["bytes=100-", cap * 3, { start: 100, end: cap + 99 }],
    ["bytes=0-99999999", cap * 3, { start: 0, end: cap - 1 }],
  ])("parses and caps %s", (value, size, expected) => {
    expect(parseRecordingRange(value, size)).toEqual(expected);
  });

  it.each([
    "",
    "bytes=",
    "bytes=-10",
    "bytes=-",
    "bytes=0-1,2-3",
    "bytes=3-2",
    "bytes=10-",
    "bytes=1.5-2",
    "bytes=+1-2",
    "bytes= 1-2",
    "Bytes=0-1",
    "items=0-1",
    "bytes=0-1x",
    "bytes=0-1\n",
    "bytes=9007199254740992-",
    "bytes=0-9007199254740992",
  ])("rejects %j", value => {
    expect(parseRecordingRange(value, 10)).toBeNull();
  });
});

describe("authenticated recording delivery", () => {
  it("uses createContext for Bearer-only requests and keeps workspace ownership", async () => {
    context.mockResolvedValue({
      user: { id: 7 },
      banned: false,
      disposableRejected: false,
    });
    const res = await request("bytes=0-1", id, "GET", true);
    expect(context).toHaveBeenCalledWith({
      req: expect.objectContaining({
        headers: { authorization: "Bearer neon-session", range: "bytes=0-1" },
      }),
      res: expect.any(Object),
      provisionWorkspace: false,
    });
    expect(authenticate).not.toHaveBeenCalled();
    expect(workspace).toHaveBeenCalledWith(7);
    expect(openRecording).toHaveBeenCalledWith({
      client,
      sandboxId: "desktop-7",
      id,
    });
    expect(res.statusCode).toBe(206);
  });

  it.each([
    [{ user: null, banned: false }, 401],
    [{ user: null, banned: true }, 403],
    [{ user: null, disposableRejected: true }, 403],
  ])(
    "denies unauthenticated or rejected contexts before lookup (%j)",
    async (value, status) => {
      context.mockResolvedValue(value);
      expect((await request("bytes=0-1", id, "GET", true)).statusCode).toBe(
        status
      );
      expect(workspace).not.toHaveBeenCalled();
      expect(openRecording).not.toHaveBeenCalled();
    }
  );

  it("returns capped 206 bytes with exact media headers", async () => {
    const res = await request("bytes=100-");
    expect(res.statusCode).toBe(206);
    expect(res.headers).toEqual({
      "cache-control": "private, no-store",
      "accept-ranges": "bytes",
      "content-type": "video/mp4",
      "content-length": cap,
      "content-range": "bytes 100-" + (cap + 99) + "/" + 3 * cap,
    });
    expect((res.payload as Buffer).length).toBe(cap);
    expect(read).toHaveBeenCalledWith(100, cap + 99);
  });

  it("serves a small whole file and clamps a range at EOF", async () => {
    openRecording.mockResolvedValue({ size: 12, read });
    const whole = await request();
    expect(whole.statusCode).toBe(200);
    expect(whole.headers["content-length"]).toBe(12);
    expect(whole.headers["content-range"]).toBeUndefined();
    expect((whole.payload as Buffer).length).toBe(12);
    const partial = await request("bytes=10-999");
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["content-range"]).toBe("bytes 10-11/12");
    expect(partial.headers["content-length"]).toBe(2);
  });

  it.each([
    undefined,
    "bytes=999999999-",
    "bytes=5-3",
    "bytes=0-1,4-5",
    "bytes=-20",
    "nonsense",
  ])("returns 416 for %s without reading bytes", async range => {
    const res = await request(range);
    expect(res.statusCode).toBe(416);
    expect(res.headers["content-range"]).toBe("bytes */" + 3 * cap);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    [1, "GET"],
    [2, "GET"],
    [1, "HEAD"],
    [2, "HEAD"],
  ] as const)(
    "uses only caller %s's sandbox for %s despite supplied query parameters",
    async (owner, method) => {
      authenticate.mockResolvedValue({ id: owner });
      await request("bytes=0-1", id, method);
      expect(workspace).toHaveBeenCalledWith(owner);
      expect(openRecording).toHaveBeenCalledWith({
        client,
        sandboxId: "desktop-" + owner,
        id,
      });
    }
  );

  it("does not expose a recording that exists only in another user's sandbox", async () => {
    openRecording.mockImplementation(async ({ sandboxId }) =>
      sandboxId === "desktop-2" ? { size: 12, read } : undefined
    );
    expect((await request("bytes=0-1")).statusCode).toBe(404);
    authenticate.mockResolvedValue({ id: 2 });
    expect((await request("bytes=0-1")).statusCode).toBe(206);
  });

  it.each(["GET", "HEAD"])(
    "returns 404 for %s without a workspace or saved desktop",
    async method => {
      workspace.mockResolvedValue(null);
      const res = await request("bytes=0-1", id, method);
      expect(res.statusCode).toBe(404);
      expect(res.payload).toEqual({ error: "Recording unavailable" });
      expect(workspace).toHaveBeenCalledWith(1);
      expect(openRecording).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    }
  );

  it("returns 404 when that caller has no recording, sandbox, or E2B client", async () => {
    openRecording.mockResolvedValue(undefined);
    expect((await request()).statusCode).toBe(404);
    openRecording.mockClear();
    workspace.mockResolvedValue(null);
    expect((await request()).statusCode).toBe(404);
    workspace.mockResolvedValue("desktop-1");
    getClient.mockReturnValue(null);
    expect((await request()).statusCode).toBe(404);
    expect(openRecording).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["not-a-uuid", "../../etc/passwd", id + "\n", id + ";echo bad", ""])(
    "rejects invalid ID %j before sandbox access",
    async value => {
      expect((await request("bytes=0-1", value)).statusCode).toBe(400);
      expect(workspace).not.toHaveBeenCalled();
      expect(openRecording).not.toHaveBeenCalled();
    }
  );

  it("authenticates HEAD and emits headers without bytes", async () => {
    const res = await request("bytes=10-19", id, "HEAD");
    expect(authenticate).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(206);
    expect(res.headers["content-length"]).toBe(10);
    expect(res.headers["content-range"]).toBe("bytes 10-19/" + 3 * cap);
    expect(res.payload).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["GET", "HEAD"])(
    "rejects unauthenticated %s before workspace access",
    async method => {
      authenticate.mockRejectedValue(
        new HttpError(403, "Invalid session cookie")
      );
      const res = await request("bytes=0-1", id, method);
      expect(res.statusCode).toBe(403);
      expect(workspace).not.toHaveBeenCalled();
      expect(openRecording).not.toHaveBeenCalled();
    }
  );

  it("honors the helper's already-sent unauthorized response", async () => {
    authenticate.mockImplementation(async (_req, res) => {
      res.status(401).json({ error: "Unauthorized" });
      return null;
    });
    expect((await request()).statusCode).toBe(401);
    expect(workspace).not.toHaveBeenCalled();
  });

  it("returns a small error before successful media headers on a failed read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      read.mockRejectedValue(new Error("offline"));
      const res = await request("bytes=0-1");
      expect(res.statusCode).toBe(500);
      expect(res.payload).toEqual({ error: "Could not load recording." });
      expect(res.headers["content-range"]).toBeUndefined();
      expect(res.headers["content-length"]).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });
});
