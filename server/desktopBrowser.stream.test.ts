import { afterEach, describe, expect, it, vi } from "vitest";
import { peekDesktopScreen, resetDesktopStreamCache } from "./desktopBrowser";
import { desktopSandboxTimeoutMs, type E2BSandboxLike } from "./e2b";

/** A desktop that answers its readiness probe and returns a small PNG capture. */
function fakeSandbox() {
  const run = vi.fn(async (_command: string) => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  }));
  const read = vi.fn(
    async (_path: string, _options?: { format?: "bytes" | "text" }) =>
      new Uint8Array([137, 80, 78, 71])
  );
  const remove = vi.fn(async () => true);
  const sandbox = {
    sandboxId: "sbx-desktop",
    commands: { run },
    files: { read, remove },
  } as unknown as E2BSandboxLike;
  const connect = vi.fn(async () => sandbox);
  const create = vi.fn(async () => sandbox);
  return { sandbox, run, read, remove, client: { connect, create } };
}

afterEach(() => {
  resetDesktopStreamCache();
  vi.useRealTimers();
});

describe("peekDesktopScreen", () => {
  it("captures a ready desktop as a PNG data URI without booting anything", async () => {
    const { sandbox, client, run, read, remove } = fakeSandbox();

    await expect(
      peekDesktopScreen({ client, sandboxId: sandbox.sandboxId })
    ).resolves.toEqual({ ok: true, dataUri: "data:image/png;base64,iVBORw==" });

    expect(client.connect).toHaveBeenCalledWith(sandbox.sandboxId, {
      timeoutMs: desktopSandboxTimeoutMs(),
    });
    expect(client.create).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith(
      expect.stringMatching(/^scrot --pointer \/tmp\/nova-browse-.*\.png$/),
      expect.anything()
    );
    expect(read).toHaveBeenCalledWith(expect.any(String), { format: "bytes" });
    expect(remove).toHaveBeenCalledWith(read.mock.calls[0][0]);
  });

  it("reports an unreachable sandbox without creating a replacement", async () => {
    const { client, run } = fakeSandbox();
    client.connect.mockRejectedValue(new Error("sandbox not found"));

    await expect(
      peekDesktopScreen({ client, sandboxId: "sbx-gone" })
    ).resolves.toEqual({ ok: false, reason: "unreachable" });
    expect(client.create).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["display", "session", "transport"])(
    "reports a failed %s probe without starting a desktop session",
    async failure => {
      const { client, run, read } = fakeSandbox();
      if (failure === "transport")
        run.mockRejectedValueOnce(new Error("probe timed out"));
      else
        run.mockImplementationOnce(async command => {
          expect(command).toContain(
            failure === "display" ? "xdpyinfo" : "pgrep -x xfce4-session"
          );
          return {
            exitCode: failure === "display" ? 25 : 24,
            stdout: "",
            stderr: "",
          };
        });

      await expect(
        peekDesktopScreen({ client, sandboxId: "sbx-desktop" })
      ).resolves.toEqual({ ok: false, reason: "not-ready" });
      expect(client.create).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
    }
  );

  it.each(["scrot", "files.read"])(
    "reports a failed %s capture and retries the next poll",
    async failure => {
      const { client, run, read } = fakeSandbox();
      if (failure === "scrot")
        run
          .mockImplementationOnce(async () => ({
            exitCode: 0,
            stdout: "",
            stderr: "",
          }))
          .mockRejectedValueOnce(new Error("capture timed out"));
      else read.mockRejectedValueOnce(new Error("read failed"));
      const input = { client, sandboxId: "sbx-desktop" };

      await expect(peekDesktopScreen(input)).resolves.toEqual({
        ok: false,
        reason: "capture-failed",
      });
      await expect(peekDesktopScreen(input)).resolves.toMatchObject({
        ok: true,
      });
    }
  );

  it("shares nearby captures and captures afresh after a cache reset", async () => {
    const { client, run } = fakeSandbox();
    const input = { client, sandboxId: "sbx-desktop" };

    const first = await peekDesktopScreen(input);
    expect(await peekDesktopScreen(input)).toEqual(first);
    const captures = () =>
      run.mock.calls.filter(([command]) =>
        command.startsWith("scrot --pointer")
      );
    expect(captures()).toHaveLength(1);

    resetDesktopStreamCache();
    expect(await peekDesktopScreen(input)).toEqual(first);
    expect(captures()).toHaveLength(2);
  });

  it("expires cached frames after 800 ms", async () => {
    vi.useFakeTimers();
    const { client, read } = fakeSandbox();
    const input = { client, sandboxId: "sbx-desktop" };
    await peekDesktopScreen(input);
    await vi.advanceTimersByTimeAsync(799);
    await peekDesktopScreen(input);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await peekDesktopScreen(input);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps sandbox frames separate and prunes beyond eight entries", async () => {
    const { client, read } = fakeSandbox();
    for (let index = 0; index < 9; index += 1)
      await peekDesktopScreen({ client, sandboxId: `sbx-${index}` });
    expect(read).toHaveBeenCalledTimes(9);
    await peekDesktopScreen({ client, sandboxId: "sbx-8" });
    expect(read).toHaveBeenCalledTimes(9);
    await peekDesktopScreen({ client, sandboxId: "sbx-0" });
    expect(read).toHaveBeenCalledTimes(10);
  });
});
