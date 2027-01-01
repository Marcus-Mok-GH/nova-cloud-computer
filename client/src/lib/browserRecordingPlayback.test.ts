import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RECORDING_CHUNK_BYTES as chunk } from "@shared/browserRecording";
import {
  fetchBrowserRecording,
  MAX_RECORDING_BLOB_BYTES,
} from "./browserRecordingPlayback";

const { token } = vi.hoisted(() => ({ token: vi.fn() }));
vi.mock("./neonAuth", () => ({ getNeonAccessToken: token }));
const id = "12345678-1234-4234-8234-123456789abc";
const fetchMock = vi.fn();
const signal = () => new AbortController().signal;
function range(
  start: number,
  end: number,
  size: number,
  body = new Uint8Array(end - start + 1)
) {
  return new Response(body, {
    status: 206,
    headers: {
      "Content-Range": "bytes " + start + "-" + end + "/" + size,
      "Content-Length": String(end - start + 1),
      "Content-Type": "video/mp4",
    },
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  token.mockResolvedValue("existing-neon-jwt");
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("authenticated recording Blob fetch", () => {
  it("fetches sequential capped ranges with header-only Bearer auth", async () => {
    fetchMock
      .mockResolvedValueOnce(range(0, chunk - 1, chunk + 3))
      .mockResolvedValueOnce(
        range(chunk, chunk + 2, chunk + 3, new Uint8Array([1, 2, 3]))
      );
    const abortSignal = signal();
    const blob = await fetchBrowserRecording(id, abortSignal);
    expect(blob.size).toBe(chunk + 3);
    expect(blob.type).toBe("video/mp4");
    expect(new Uint8Array(await blob.slice(chunk).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3])
    );
    expect(fetchMock.mock.calls).toEqual([
      [
        "/api/browser/recording/" + id,
        expect.objectContaining({
          headers: {
            Authorization: "Bearer existing-neon-jwt",
            Range: "bytes=0-" + (chunk - 1),
          },
          signal: abortSignal,
          cache: "no-store",
          credentials: "include",
          redirect: "error",
        }),
      ],
      [
        "/api/browser/recording/" + id,
        expect.objectContaining({
          headers: {
            Authorization: "Bearer existing-neon-jwt",
            Range: "bytes=" + chunk + "-" + (chunk + 2),
          },
        }),
      ],
    ]);
  });

  it("rejects above cap before reading the first body", async () => {
    const response = range(0, chunk - 1, MAX_RECORDING_BLOB_BYTES + 1);
    const reader = vi.spyOn(response.body!, "getReader");
    const cancel = vi.spyOn(response.body!, "cancel");
    fetchMock.mockResolvedValue(response);
    await expect(fetchBrowserRecording(id, signal())).rejects.toThrow(
      "32 MiB limit"
    );
    expect(reader).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([200, 401, 403, 404, 416, 500])("rejects status %s", async status => {
    fetchMock.mockResolvedValue(new Response("error", { status }));
    await expect(fetchBrowserRecording(id, signal())).rejects.toThrow(
      status === 416 ? "invalid byte range" : "could not be loaded"
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["Content-Range", "bytes 1-2/3"],
    ["Content-Range", "bytes 0-1/3"],
    ["Content-Range", "bytes 0-2/9007199254740992"],
    ["Content-Range", "bytes */3"],
    ["Content-Length", "4"],
    ["Content-Type", "text/html"],
  ])("rejects bad %s: %s", async (name, value) => {
    const response = range(0, 2, 3);
    response.headers.set(name, value);
    fetchMock.mockResolvedValue(response);
    await expect(fetchBrowserRecording(id, signal())).rejects.toThrow(
      "invalid byte range"
    );
  });

  it.each([2, 4])(
    "rejects a body of %s bytes when the range promises 3",
    async length => {
      fetchMock.mockResolvedValue(range(0, 2, 3, new Uint8Array(length)));
      await expect(fetchBrowserRecording(id, signal())).rejects.toThrow(
        "invalid byte range"
      );
    }
  );

  it("rejects a changing total between ranges", async () => {
    fetchMock
      .mockResolvedValueOnce(range(0, chunk - 1, chunk + 3))
      .mockResolvedValueOnce(range(chunk, chunk + 2, chunk + 4));
    await expect(fetchBrowserRecording(id, signal())).rejects.toThrow(
      "invalid byte range"
    );
  });

  it("stops between ranges when canceled", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      return range(0, chunk - 1, chunk + 3);
    });
    await expect(
      fetchBrowserRecording(id, controller.signal)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not fetch after cancellation while resolving auth", async () => {
    const controller = new AbortController();
    token.mockImplementation(async () => {
      controller.abort();
      return "jwt";
    });
    await expect(
      fetchBrowserRecording(id, controller.signal)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails without a token and never requests media", async () => {
    token.mockResolvedValue(null);
    await expect(fetchBrowserRecording(id, signal())).rejects.toThrow(
      "sign in again"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
