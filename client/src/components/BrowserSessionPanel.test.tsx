// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserSessionPanel } from "./BrowserSessionPanel";
import { RecordingPlaybackError } from "@/lib/browserRecordingPlayback";

const { fetchRecording, query } = vi.hoisted(() => ({
  fetchRecording: vi.fn(),
  query: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: { browser: { recording: { useQuery: query } } },
}));
vi.mock("./BrowserLivestream", () => ({
  BrowserLivestream: () => <div>Live</div>,
}));
vi.mock("@/lib/browserRecordingPlayback", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/browserRecordingPlayback")>()),
  fetchBrowserRecording: fetchRecording,
}));

const id = "12345678-1234-4234-8234-123456789abc";
const nextId = "22345678-1234-4234-8234-123456789abc";
let container: HTMLDivElement;
let root: Root;
const createUrl = vi.fn();
const revokeUrl = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  query.mockReturnValue({ data: { status: "ready" }, refetch: vi.fn() });
  createUrl.mockReturnValue("blob:recording");
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = createUrl;
      static revokeObjectURL = revokeUrl;
    }
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function render(recordingId = id) {
  act(() =>
    root.render(
      <BrowserSessionPanel recordingId={recordingId} active={false} />
    )
  );
}
async function failVideo() {
  await act(async () => {
    container.querySelector("video")!.dispatchEvent(new Event("error"));
  });
}

it("preserves native playback until an error, then replaces it with a Blob player", async () => {
  fetchRecording.mockResolvedValue(new Blob(["mp4"], { type: "video/mp4" }));
  render();
  const native = container.querySelector("video")!;
  expect(native.getAttribute("src")).toBe("/api/browser/recording/" + id);
  expect(fetchRecording).not.toHaveBeenCalled();
  await failVideo();
  const player = container.querySelector("video")!;
  expect(player).not.toBe(native);
  expect(player.getAttribute("src")).toBe("blob:recording");
  expect(player.controls).toBe(true);
  expect(fetchRecording).toHaveBeenCalledWith(id, expect.any(AbortSignal));
  expect(createUrl).toHaveBeenCalledOnce();
  render(nextId);
  expect(revokeUrl).toHaveBeenCalledWith("blob:recording");
  expect(container.querySelector("video")!.getAttribute("src")).toBe(
    "/api/browser/recording/" + nextId
  );
});

it.each(["unmount", "ID change"])(
  "revokes failed Blob playback immediately without retrying or revoking again on %s",
  async action => {
    fetchRecording.mockResolvedValue(new Blob(["mp4"]));
    render();
    await failVideo();
    expect(revokeUrl).not.toHaveBeenCalled();
    await failVideo();
    expect(revokeUrl).toHaveBeenCalledOnce();
    expect(revokeUrl).toHaveBeenCalledWith("blob:recording");
    expect(container.querySelector("video")).toBeNull();
    expect(container.textContent).toContain(
      "The browser recording could not be loaded."
    );
    render();
    expect(container.querySelector("video")).toBeNull();
    expect(fetchRecording).toHaveBeenCalledOnce();
    expect(createUrl).toHaveBeenCalledOnce();
    if (action === "unmount") act(() => root.unmount());
    else render(nextId);
    expect(revokeUrl).toHaveBeenCalledOnce();
    expect(fetchRecording).toHaveBeenCalledOnce();
  }
);

it.each([
  [
    new Error("private transport details"),
    "The browser recording could not be loaded.",
  ],
  [
    new RecordingPlaybackError(
      "This recording exceeds the 32 MiB limit for authenticated playback."
    ),
    "32 MiB limit",
  ],
  [
    new RecordingPlaybackError(
      "The browser recording returned an invalid byte range."
    ),
    "invalid byte range",
  ],
])("shows a clear fallback failure", async (error, message) => {
  fetchRecording.mockRejectedValue(error);
  render();
  await failVideo();
  expect(container.querySelector("video")).toBeNull();
  expect(container.textContent).toContain(message);
  expect(container.textContent).not.toContain("private transport details");
  expect(createUrl).not.toHaveBeenCalled();
});

it.each(["unmount", "ID change"])(
  "cancels pending work on %s and ignores late results",
  async action => {
    let finish!: (blob: Blob) => void;
    fetchRecording.mockImplementation(
      () =>
        new Promise<Blob>(resolve => {
          finish = resolve;
        })
    );
    render();
    await failVideo();
    expect(container.textContent).toContain(
      "Loading authenticated browser recording"
    );
    const signal = fetchRecording.mock.calls[0][1] as AbortSignal;
    if (action === "unmount") act(() => root.unmount());
    else render(nextId);
    expect(signal.aborted).toBe(true);
    await act(async () => finish(new Blob(["late"])));
    expect(createUrl).not.toHaveBeenCalled();
  }
);

it("revokes a completed object URL on unmount", async () => {
  fetchRecording.mockResolvedValue(new Blob(["mp4"]));
  render();
  await failVideo();
  const signal = fetchRecording.mock.calls[0][1] as AbortSignal;
  act(() => root.unmount());
  expect(signal.aborted).toBe(true);
  expect(revokeUrl).toHaveBeenCalledWith("blob:recording");
});

it.each(["unavailable", "error"])(
  "bounds active %s retries, preserves the final refresh, and leaves history terminal",
  status => {
    vi.useFakeTimers();
    const refetch = vi.fn();
    query.mockReturnValue({
      data: status === "unavailable" ? { status } : undefined,
      isError: status === "error",
      refetch,
    });
    const renderActive = (active: boolean) =>
      act(() =>
        root.render(<BrowserSessionPanel recordingId={id} active={active} />)
      );
    const interval = () => query.mock.calls.at(-1)![1].refetchInterval;
    const unavailable = {
      state: {
        data: status === "unavailable" ? { status } : undefined,
        status,
      },
    };
    renderActive(true);
    vi.advanceTimersByTime(60_000);
    expect(interval()(unavailable)).toBe(1000);
    vi.advanceTimersByTime(9_000);
    renderActive(true);
    expect(interval()(unavailable)).toBe(1000);
    vi.advanceTimersByTime(1_000);
    renderActive(true);
    expect(interval()(unavailable)).toBe(false);
    renderActive(false);
    expect(refetch).toHaveBeenCalledOnce();
    expect(interval()(unavailable)).toBe(false);
    render(nextId);
    expect(interval()(unavailable)).toBe(false);
    expect(refetch).toHaveBeenCalledOnce();
  }
);
