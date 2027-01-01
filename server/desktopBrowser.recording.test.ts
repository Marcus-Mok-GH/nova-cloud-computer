import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  readDesktopRecording,
  openDesktopRecording,
  MAX_RECORDING_CHUNK_BYTES,
  resetDesktopRecordingValidationCache,
  startDesktopRecording,
  stopDesktopRecording,
} from "./desktopBrowser";
import type { E2BSandboxLike } from "./e2b";

const id = "12345678-1234-4234-8234-123456789abc";
const ok = { exitCode: 0, stdout: "", stderr: "" };
const exec = promisify(execFile);
const localMediaTools =
  spawnSync("python3", ["--version"]).status === 0 &&
  spawnSync("ffmpeg", ["-version"]).status === 0;
function fake() {
  const run = vi.fn(async (_command: string, _options?: unknown) => ok);
  const read = vi.fn(async () => Buffer.from("0000ftypisom0000"));
  const sandbox = {
    sandboxId: "owned-desktop",
    commands: { run },
    files: { read },
  } as unknown as E2BSandboxLike;
  const client = { connect: vi.fn(async () => sandbox), create: vi.fn() };
  return { run, read, sandbox, client };
}
afterEach(() => {
  vi.useRealTimers();
  resetDesktopRecordingValidationCache();
});

describe("desktop recording", () => {
  it("probes ffmpeg then starts X11 capture detached with safe UUID paths", async () => {
    vi.useFakeTimers();
    const { sandbox, run } = fake();
    const pending = startDesktopRecording(sandbox);
    await vi.advanceTimersByTimeAsync(500);
    const recording = await pending;
    expect(recording?.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(run.mock.calls[0][0]).toBe("command -v ffmpeg >/dev/null 2>&1");
    const [command, options] = run.mock.calls[1];
    expect(options).toEqual({ background: true, timeoutMs: 0 });
    expect(command).toContain(
      "-f x11grab -video_size 1280x800 -framerate 10 -i :0"
    );
    expect(command).toContain("-pix_fmt yuv420p -movflags +faststart");
    expect(command).toContain(
      "/tmp/nova-recording-" + recording?.id + ".partial.mp4"
    );
    expect(command).toContain('wait "$pid"');
    expect(command).toContain("-map 0:v:0 -c copy -f null -");
    expect(run.mock.calls[2][0]).not.toContain("\0");
  });

  it("leaves recording unavailable when ffmpeg is missing or the probe fails", async () => {
    for (const transportFailure of [false, true]) {
      const { sandbox, run } = fake();
      if (transportFailure) run.mockRejectedValue(new Error("offline"));
      else run.mockResolvedValue({ ...ok, exitCode: 1 });
      expect(await startDesktopRecording(sandbox)).toBeUndefined();
      if (!transportFailure) expect(run).toHaveBeenCalledTimes(1);
      expect(
        run.mock.calls.some(([, options]) => (options as any)?.background)
      ).toBe(false);
    }
  });

  it.each(["nonzero", "rejected", "timeout"])(
    "closes and cleans up after a %s post-launch process probe",
    async failure => {
      vi.useFakeTimers();
      const { sandbox, run } = fake();
      run.mockImplementation(async command => {
        if (command.startsWith("pid=$(cat ")) {
          if (failure === "rejected") throw new Error("probe failed");
          if (failure === "timeout") return new Promise<never>(() => {});
          return { ...ok, exitCode: 1 };
        }
        return ok;
      });

      const pending = startDesktopRecording(sandbox);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toBeUndefined();
      const launch = run.mock.calls.find(
        ([, options]) => (options as { background?: boolean })?.background
      )![0];
      const closed = launch.match(/test ! -e (\S+\.closed)/)![1];
      expect(
        run.mock.calls.some(
          ([command]) =>
            command.startsWith("touch " + closed + ";") &&
            command.includes('kill -INT "$pid"')
        )
      ).toBe(true);
      expect(run.mock.calls.at(-1)?.[0]).toContain('kill -KILL "$pid"');
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("cleans up a failed launch and tolerates cleanup transport errors", async () => {
    const { sandbox, run } = fake();
    run.mockImplementation(async (_command, options) => {
      if ((options as { background?: boolean })?.background)
        throw new Error("launch failed");
      return ok;
    });
    expect(await startDesktopRecording(sandbox)).toBeUndefined();
    expect(
      run.mock.calls.some(([command]) => command.includes('kill -INT "$pid"'))
    ).toBe(true);
    run.mockRejectedValue(new Error("disconnected"));
    await expect(
      stopDesktopRecording({ id, sandbox })
    ).resolves.toBeUndefined();
  });

  it("stops only its validated process with SIGINT and waits for the completed file", async () => {
    const { sandbox, run } = fake();
    await stopDesktopRecording({ id, sandbox });
    expect(run.mock.calls[0][0]).toContain('kill -INT "$pid"');
    expect(run.mock.calls[0][0]).toContain('/proc/"$pid"/cmdline');
    expect(run.mock.calls[1][0]).toBe(
      "test -s /tmp/nova-recording-" + id + ".mp4"
    );
  });

  it("bounds finalization and kills only its recorder if MP4 publication fails", async () => {
    vi.useFakeTimers();
    const { sandbox, run } = fake();
    run.mockImplementation(async command => ({
      ...ok,
      exitCode: command.startsWith("test -s") ? 1 : 0,
    }));
    const pending = stopDesktopRecording({ id, sandbox });
    await vi.advanceTimersByTimeAsync(11_000);
    await pending;
    expect(run.mock.calls.at(-1)?.[0]).toContain('kill -KILL "$pid"');
  });

  it.each(["../../etc/passwd", "$(touch /tmp/injected)", "", "not-a-uuid"])(
    "rejects unsafe ID %s before connecting or running commands",
    async value => {
      const { sandbox, run, client } = fake();
      expect(
        await readDesktopRecording({
          client,
          sandboxId: "owned-desktop",
          id: value,
        })
      ).toEqual({ status: "unavailable" });
      await stopDesktopRecording({ id: value, sandbox });
      expect(client.connect).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    }
  );

  it.each(["probe", "launch", "disconnect", "stop", "publish"])("bounds a hung %s transport", async phase => {
    vi.useFakeTimers();
    const { sandbox, run } = fake();
    const never = new Promise<never>(() => {});
    run.mockImplementation(async (command, options) => {
      if (phase === "probe" && command.startsWith("command -v")) return never;
      if (phase === "launch" && (options as any)?.background) return never;
      if (phase === "disconnect" && (options as any)?.background)
        return { disconnect: () => never } as any;
      if (phase === "stop" && command.includes('kill -INT')) return never;
      if (phase === "publish" && command.startsWith("test -s")) return never;
      return ok;
    });
    const pending = ["stop", "publish"].includes(phase)
      ? stopDesktopRecording({ id, sandbox })
      : startDesktopRecording(sandbox);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(4000);
    expect(settled).toBe(true);
    await pending;
    expect(run.mock.calls.filter(([, options]) => !(options as any)?.background)
      .every(([, options]) => (options as any).timeoutMs <= 500)).toBe(true);
    expect(run.mock.calls.some(([command]) => command.includes('kill -KILL'))).toBe(true);
  });

  it("guards a detached launch that arrives after cleanup", async () => {
    vi.useFakeTimers();
    const { sandbox, run } = fake();
    const pending = startDesktopRecording(sandbox);
    await vi.advanceTimersByTimeAsync(500);
    const recording = await pending;
    const launch = run.mock.calls.find(([, options]) => (options as any)?.background)![0];
    expect(launch.indexOf('.closed || exit 0')).toBeLessThan(launch.indexOf('ffmpeg -nostdin'));
    expect(launch).toContain('then kill -INT "$pid"; fi');
    await stopDesktopRecording(recording!);
    expect(run.mock.calls.some(([command]) => command.startsWith('touch ') && command.includes('.closed;'))).toBe(true);
  });

  it.each([true, false])("distinguishes pending capture from missing/stale capture (%s)", async pending => {
    const { client, run } = fake();
    run.mockImplementation(async command => ({ ...ok,
      exitCode: command.includes('stat -c %Y') && pending ? 0 : 1,
    }));
    expect(await readDesktopRecording({ client, sandboxId: "owned-desktop", id }))
      .toEqual({ status: pending ? "pending" : "unavailable" });
    const probe = run.mock.calls.find(([command]) => command.includes('stat -c %Y'))![0];
    expect(probe).toContain('/proc/"$pid"/cmdline');
    expect(probe).toContain('.pending');
    expect(probe).toContain('-lt 30');
  });

  it("checks completed metadata without reading video into readiness", async () => {
    const { client, run, read } = fake();
    run.mockResolvedValue({ ...ok, stdout: "500000000:1:2:3\n" });
    expect(
      await readDesktopRecording({ client, sandboxId: "owned-desktop", id })
    ).toEqual({ status: "ready" });
    expect(client.connect).toHaveBeenCalledWith(
      "owned-desktop",
      expect.anything()
    );
    expect(client.create).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const command = run.mock.calls[0][0];
    expect(command).toContain("/tmp/nova-recording-" + id + ".mp4");
    expect(command).not.toContain(".partial.mp4");
    expect(command).toContain("os.O_NOFOLLOW");
    expect(command).toContain("stat.S_ISREG");
    expect(command).toContain("f.read(12)[4:8] == b'ftyp'");
    expect(command).not.toContain("base64.b64encode");
  });

  it.each([
    { phase: "connect", timeoutMs: 1000 },
    { phase: "inspection", timeoutMs: 500 },
    { phase: "validation", timeoutMs: 5000 },
  ])("bounds hung $phase transports in both public readers", async ({ phase, timeoutMs }) => {
    vi.useFakeTimers();
    const { client, run } = fake();
    const never = new Promise<never>(() => {});
    if (phase === "connect") client.connect.mockReturnValue(never);
    run.mockImplementation(async command => {
      if (command.includes("stat -c %Y")) return { ...ok, exitCode: 1 };
      if ((phase === "inspection" && command.startsWith("python3")) ||
          (phase === "validation" && command.startsWith("ffmpeg")))
        return never;
      return { ...ok, stdout: "100:1:2:3" };
    });
    const input = { client, sandboxId: "owned-desktop", id };
    for (const reader of [openDesktopRecording, readDesktopRecording]) {
      const isReadiness = reader === readDesktopRecording;
      // Readiness retries open after checking for pending publication.
      const deadline = timeoutMs * (isReadiness ? 2 : 1);
      const pending = reader(input);
      let settled = false;
      void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(await pending).toEqual(isReadiness ? { status: "unavailable" } : undefined);
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(client.connect).toHaveBeenCalledWith(
      "owned-desktop",
      expect.objectContaining({ requestTimeoutMs: 1000 })
    );
    for (const [command, options] of run.mock.calls) {
      expect(options).toEqual({ timeoutMs: command.startsWith("ffmpeg") ? 5000 : 500 });
    }
  });

  it.each([2, 3])("bounds a hung readiness connection on attempt %s", async attempt => {
    vi.useFakeTimers();
    const { client, run, sandbox } = fake();
    client.connect.mockImplementation(async () =>
      client.connect.mock.calls.length === attempt ? new Promise<never>(() => {}) : sandbox
    );
    run.mockResolvedValue({ ...ok, exitCode: 1 });
    const pending = readDesktopRecording({ client, sandboxId: "owned-desktop", id });
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(await pending).toEqual({ status: "unavailable" });
    expect(client.connect).toHaveBeenCalledTimes(attempt);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a hung range transport within two seconds and clears its timer", async () => {
    vi.useFakeTimers();
    const { client, run } = fake();
    run.mockResolvedValueOnce({ ...ok, stdout: "100:1:2:3" });
    const recording = await openDesktopRecording({ client, sandboxId: "owned-desktop", id });
    expect(recording).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
    run.mockReturnValue(new Promise<never>(() => {}));
    const pending = recording!.read(0, 3);
    const rejected = expect(pending).rejects.toThrow("Recording operation timed out");
    let settled = false;
    void pending.catch(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await rejected;
    expect(run.mock.calls.at(-1)?.[1]).toEqual({ timeoutMs: 2000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not cache validation that succeeds after its deadline", async () => {
    vi.useFakeTimers();
    const { client, run } = fake();
    let finishValidation!: (result: typeof ok) => void;
    const validation = new Promise<typeof ok>(resolve => { finishValidation = resolve; });
    run.mockImplementation(async command =>
      command.startsWith("python3") ? { ...ok, stdout: "100:1:2:3" } : validation
    );
    const input = { client, sandboxId: "owned-desktop", id };
    const pending = openDesktopRecording(input);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    finishValidation(ok);
    await vi.advanceTimersByTimeAsync(0);
    run.mockImplementation(async command =>
      command.startsWith("python3") ? { ...ok, stdout: "100:1:2:3" } : { ...ok, exitCode: 1 }
    );
    expect(await openDesktopRecording(input)).toBeUndefined();
    expect(run.mock.calls.filter(([command]) => command.startsWith("ffmpeg"))).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("seeks and reads only the requested bounded bytes", async () => {
    const { client, run, read } = fake();
    run.mockResolvedValueOnce({ ...ok, stdout: "500000000:1:2:3" });
    const recording = await openDesktopRecording({
      client,
      sandboxId: "owned-desktop",
      id,
    });
    run.mockResolvedValue({
      ...ok,
      stdout: Buffer.from("abcd").toString("base64"),
    });
    expect(await recording!.read(100, 103)).toEqual(Buffer.from("abcd"));
    const command = run.mock.calls.at(-1)![0];
    expect(command).toContain("f.seek(100)");
    expect(command).toContain("f.read(4)");
    expect(command).toContain("stamp == '500000000:1:2:3'");
    expect(read).not.toHaveBeenCalled();
    const calls = run.mock.calls.length;
    for (const [start, end] of [
      [-1, 2],
      [2, 1],
      [0, MAX_RECORDING_CHUNK_BYTES],
      [0.5, 2],
      [0, 500000000],
      [NaN, 2],
    ]) {
      await expect(recording!.read(start, end)).rejects.toThrow(
        "Invalid recording byte range"
      );
    }
    expect(run).toHaveBeenCalledTimes(calls);
  });

  it.each(["", "0", "11", "12x", "NaN", "9007199254740992"])(
    "rejects invalid metadata %s",
    async stdout => {
      const { client, run } = fake();
      run.mockImplementation(async command => ({ ...ok, stdout, exitCode: command.includes("stat -c %Y") ? 1 : 0 }));
      expect(
        await readDesktopRecording({ client, sandboxId: "owned-desktop", id })
      ).toEqual({ status: "unavailable" });
    }
  );

  it("rejects incomplete bytes and failed reads", async () => {
    const { client, run } = fake();
    run.mockResolvedValueOnce({ ...ok, stdout: "100:1:2:3" });
    const recording = await openDesktopRecording({
      client,
      sandboxId: "owned-desktop",
      id,
    });
    for (const result of [
      { ...ok, stdout: "YQ==" },
      { ...ok, stdout: "!!!!" },
      { ...ok, exitCode: 1, stdout: "YWJjZA==" },
    ]) {
      run.mockResolvedValue(result);
      await expect(recording!.read(0, 3)).rejects.toThrow();
    }
  });

  it("validates once per unchanged completed file and retries failed validation", async () => {
    const { client, run } = fake();
    let stamp = "100:1:2:3";
    let valid = false;
    run.mockImplementation(async command =>
      command.startsWith("python3")
        ? { ...ok, stdout: stamp }
        : { ...ok, exitCode: valid ? 0 : 1 }
    );
    const input = { client, sandboxId: "owned-desktop", id };
    expect(await readDesktopRecording(input)).toEqual({ status: "unavailable" });
    valid = true;
    expect(await readDesktopRecording(input)).toEqual({ status: "ready" });
    expect(await readDesktopRecording(input)).toEqual({ status: "ready" });
    expect(
      run.mock.calls.filter(([command]) => command.startsWith("ffmpeg"))
    ).toHaveLength(3);
    stamp = "100:1:2:4";
    valid = false;
    expect(await readDesktopRecording(input)).toEqual({ status: "unavailable" });
    expect(
      run.mock.calls.filter(([command]) => command.startsWith("ffmpeg"))
    ).toHaveLength(5);
  });

  it("returns not ready for unpublished/invalid files and transport errors", async () => {
    const { client, run } = fake();
    run.mockResolvedValue({ ...ok, exitCode: 1 });
    expect(
      await readDesktopRecording({ client, sandboxId: "owned-desktop", id })
    ).toEqual({ status: "unavailable" });
    client.connect.mockRejectedValue(new Error("gone"));
    expect(
      await readDesktopRecording({ client, sandboxId: "owned-desktop", id })
    ).toEqual({ status: "unavailable" });
  });

  it.skipIf(!localMediaTools)(
    "runs the sandbox reader against a real finalized MP4, rejects replacement and symlinks",
    async () => {
      const recordingId = randomUUID();
      const completed = "/tmp/nova-recording-" + recordingId + ".mp4";
      const partial = "/tmp/nova-recording-" + recordingId + ".partial.mp4";
      const marker = "/tmp/nova-recording-" + recordingId + ".pending";
      const { client, run, read } = fake();
      run.mockImplementation(async command => {
        try {
          const result = await exec("sh", ["-c", command], {
            maxBuffer: 2 * MAX_RECORDING_CHUNK_BYTES,
          });
          return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
        } catch (error) {
          const failed = error as {
            code?: number;
            stdout?: string;
            stderr?: string;
          };
          return {
            exitCode: Number(failed.code) || 1,
            stdout: failed.stdout ?? "",
            stderr: failed.stderr ?? "",
          };
        }
      });
      const input = { client, sandboxId: "owned-desktop", id: recordingId };
      try {
        await exec("ffmpeg", [
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=32x32:d=0.2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          partial,
        ]);
        expect(await readDesktopRecording(input)).toEqual({ status: "unavailable" });
        await writeFile(marker, "");
        expect(await readDesktopRecording(input)).toEqual({ status: "pending" });
        const stale = new Date(Date.now() - 60_000);
        await utimes(marker, stale, stale);
        expect(await readDesktopRecording(input)).toEqual({ status: "unavailable" });
        await rm(marker);
        await rename(partial, completed);
        expect(await readDesktopRecording(input)).toEqual({ status: "ready" });
        const recording = await openDesktopRecording(input);
        const original = await readFile(completed);
        expect(recording!.size).toBe(original.length);
        expect(await recording!.read(2, 17)).toEqual(original.subarray(2, 18));
        const corrupt = Buffer.alloc(original.length);
        original.copy(corrupt, 0, 0, 12); // Still has ftyp, but no valid video.
        await writeFile(completed, corrupt);
        await expect(recording!.read(2, 17)).rejects.toThrow();
        expect(await readDesktopRecording(input)).toEqual({ status: "unavailable" });
        await writeFile(partial, original);
        await rm(completed);
        await symlink(partial, completed);
        expect(await readDesktopRecording(input)).toEqual({ status: "unavailable" });
        expect(read).not.toHaveBeenCalled();
      } finally {
        await Promise.all([
          rm(completed, { force: true }),
          rm(partial, { force: true }),
          rm(marker, { force: true }),
        ]);
      }
    },
    15000
  );
});
