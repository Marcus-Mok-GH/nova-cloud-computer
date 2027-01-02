import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ install: vi.fn(), clients: [] as object[] }));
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
  ensureChainSyncSchema: state.install,
}));

import {
  closeDatabase,
  ensureChainSyncCaptureReady,
  invalidateChainSyncCapture,
} from "./core";

beforeEach(async () => {
  await closeDatabase();
  state.install.mockReset().mockResolvedValue(undefined);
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
    await vi.waitFor(() => expect(state.install).toHaveBeenCalledOnce());
    invalidateChainSyncCapture("primary");
    release();
    await install;
    await ensureChainSyncCaptureReady();
    expect(state.install).toHaveBeenCalledTimes(3);
    expect(state.install).toHaveBeenLastCalledWith(state.clients.at(-2));
  });
});
