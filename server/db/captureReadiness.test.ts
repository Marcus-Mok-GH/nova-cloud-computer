import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChainSyncHop } from "./chainSync";

const state = vi.hoisted(() => ({
  batch: vi.fn(),
  install: vi.fn(),
  clients: [] as object[],
}));
vi.mock("pg", () => ({
  default: {
    Client: class {
      constructor() {
        state.clients.push(this);
      }
      on() {}
      async connect() {}
      async end() {}
    },
  },
}));
vi.mock("./chainSync", async importOriginal => ({
  ...(await importOriginal<typeof import("./chainSync")>()),
  ensureChainSyncSchemas: state.batch,
}));

import {
  closeDatabase,
  ensureChainSyncCaptureReady,
  invalidateChainSyncCapture,
} from "./core";

beforeEach(async () => {
  await closeDatabase();
  state.install.mockReset().mockResolvedValue(undefined);
  // Model the batched API: skip ready hops, install concurrently, publish each
  // successful hop into the supplied set, and report failures independently.
  state.batch.mockReset().mockImplementation(async (
    hops: ChainSyncHop[],
    readyFor: Set<string>,
    onError: (backend: string, error: unknown) => void
  ) => {
    await Promise.all(hops.map(async hop => {
      if (readyFor.has(hop.backend)) return;
      try {
        await state.install(hop.client);
        readyFor.add(hop.backend);
      } catch (error) {
        onError(hop.backend, error);
      }
    }));
  });
  state.clients.length = 0;
  vi.stubEnv("DATABASE_URL", "postgres://localhost/primary");
  vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://localhost/primary");
  vi.stubEnv("BACKUP_DATABASE_URL", "postgres://localhost/backup");
  vi.stubEnv("BACKUP_DATABASE_URL_UNPOOLED", "postgres://localhost/backup");
  for (let index = 2; index <= 20; index++) {
    vi.stubEnv("BACKUP" + index + "_DATABASE_URL", "");
    vi.stubEnv("BACKUP" + index + "_DATABASE_URL_UNPOOLED", "");
  }
  vi.stubEnv("NOVA_DB_CHAIN_SYNC", "on");
});
afterEach(async () => {
  await closeDatabase();
  vi.unstubAllEnvs();
});

describe("capture readiness after migrations", () => {
  it("reinstalls capture only for the migrated hop", async () => {
    await ensureChainSyncCaptureReady();
    expect(state.install).toHaveBeenCalledTimes(2);
    expect(state.batch).toHaveBeenCalledOnce();
    expect(state.batch.mock.calls[0][0].map((hop: ChainSyncHop) => hop.backend))
      .toEqual(["primary", "backup"]);
    await ensureChainSyncCaptureReady();
    expect(state.install).toHaveBeenCalledTimes(2);
    invalidateChainSyncCapture("backup");
    await ensureChainSyncCaptureReady();
    expect(state.install).toHaveBeenCalledTimes(3);
    expect(state.install).toHaveBeenLastCalledWith(state.clients.at(-1));
  });

  it("does not cache an installation that raced a committed migration", async () => {
    let release!: () => void;
    state.install.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const install = ensureChainSyncCaptureReady();
    await vi.waitFor(() => expect(state.install).toHaveBeenCalledTimes(2));
    invalidateChainSyncCapture("primary");
    release();
    await install;
    await ensureChainSyncCaptureReady();
    expect(state.install).toHaveBeenCalledTimes(3);
    expect(state.install).toHaveBeenLastCalledWith(state.clients.at(-2));
  });

  it("does not restore cached readiness invalidated while another hop installs", async () => {
    await ensureChainSyncCaptureReady();
    invalidateChainSyncCapture("backup");
    let release!: () => void;
    state.install.mockImplementationOnce(
      () => new Promise<void>(resolve => { release = resolve; })
    );
    const install = ensureChainSyncCaptureReady();
    await vi.waitFor(() => expect(state.install).toHaveBeenCalledTimes(3));
    invalidateChainSyncCapture("primary");
    release();
    await install;
    await ensureChainSyncCaptureReady();
    expect(state.install).toHaveBeenCalledTimes(4);
    expect(state.install).toHaveBeenLastCalledWith(state.clients.at(-2));
  });

  it("retries a failed hop while retaining readiness for successful hops", async () => {
    const error = new Error("capture unavailable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      state.install.mockRejectedValueOnce(error);
      await ensureChainSyncCaptureReady();
      expect(warn).toHaveBeenCalledWith(
        "[Database] Chain sync schema not installed on primary:",
        error.message
      );
      await ensureChainSyncCaptureReady();
      expect(state.install).toHaveBeenCalledTimes(3);
      expect(state.install).toHaveBeenLastCalledWith(state.clients.at(-2));
    } finally {
      warn.mockRestore();
    }
  });
});
