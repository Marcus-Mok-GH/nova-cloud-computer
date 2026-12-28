import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The admin database panel has two very different jobs, and they are tested
 * separately here:
 *  - the routing view must never touch a socket (a page load must not wake a
 *    suspended Neon compute), so `pg.Client` must not be constructed at all;
 *  - the probe view must dial every configured hop exactly once and turn a
 *    failure into data instead of an exception.
 */

const clientConnect = vi.fn(async () => undefined);
const clientQuery = vi.fn(async () => ({ rows: [{ "?column?": 1 }] }));
const clientEnd = vi.fn(async () => undefined);
const clientConstructor = vi.fn();

vi.mock("pg", () => ({
  default: {
    Client: class {
      constructor(config: unknown) {
        clientConstructor(config);
      }
      connect = clientConnect;
      query = clientQuery;
      end = clientEnd;
    },
  },
}));

const getBackendStates = vi.fn();
const getActiveBackend = vi.fn();
const getChainSyncAdminStatus = vi.fn(async () => ({
  enabled: true,
  serving: "primary",
  targets: [],
}));

vi.mock("./core", () => ({
  getBackendStates: () => getBackendStates(),
  getActiveBackend: () => getActiveBackend(),
  getChainSyncAdminStatus: () => getChainSyncAdminStatus(),
  getDatabaseTimeoutSettings: () => ({ connectionTimeoutMillis: 4_000 }),
  resolveSsl: () => false,
}));

const executeRows = vi.fn();
/** Last query handed to the pool, so a test can pin WHAT gets asked. */
let executedQuery: unknown;
const getDbMock = vi.fn(async () => ({
  execute: async (query: unknown) => {
    executedQuery = query;
    return { rows: executeRows() };
  },
}));

vi.mock("../db", () => ({
  getDb: () => getDbMock(),
}));

const { getDatabaseStatus, getReplicationStatus, hostOf } = await import("./status");

const PRIMARY_URL = "postgresql://user:secret@primary.example.neon.tech:5432/neondb";
const BACKUP_URL = "postgresql://user:secret@backup.example.neon.tech:5432/neondb";

function state(
  backend: "primary" | "backup" | "backup2",
  overrides: Partial<{
    configured: boolean;
    down: boolean;
    cooldownRemainingMs: number;
    lastError: string | null;
    lastErrorAt: number | null;
  }> = {}
) {
  return {
    backend,
    configured: true,
    down: false,
    cooldownRemainingMs: 0,
    lastError: null,
    lastErrorAt: null,
    ...overrides,
  };
}

describe("getDatabaseStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeRows.mockReturnValue([]);
    getActiveBackend.mockReturnValue("primary");
    getBackendStates.mockReturnValue([state("primary")]);
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_URL_UNPOOLED;
    delete process.env.BACKUP_DATABASE_URL;
    delete process.env.BACKUP2_DATABASE_URL;
    delete process.env.NOVA_DB_RECONCILE;
    process.env.DATABASE_URL = PRIMARY_URL;
  });

  afterEach(() => {
    delete process.env.DATABASE_URL;
    delete process.env.BACKUP_DATABASE_URL;
    delete process.env.BACKUP2_DATABASE_URL;
    delete process.env.NOVA_DB_RECONCILE;
  });

  it("reports the routing view with no probe and no connection", async () => {
    getBackendStates.mockReturnValue([
      state("primary"),
      state("backup", { down: true, cooldownRemainingMs: 42_000, lastError: "connection reset" }),
    ]);
    process.env.BACKUP_DATABASE_URL = BACKUP_URL;

    const status = await getDatabaseStatus();

    expect(status.activeBackend).toBe("primary");
    expect(status.failoverAvailable).toBe(true);
    expect(status.backends.map(backend => backend.backend)).toEqual(["primary", "backup"]);
    expect(status.backends[1]).toMatchObject({
      active: false,
      down: true,
      host: "backup.example.neon.tech",
      probe: null,
    });
    // The whole point of the routing view: a page load costs no I/O.
    expect(clientConstructor).not.toHaveBeenCalled();
    expect(clientConnect).not.toHaveBeenCalled();
  });

  it("probes every configured hop once and reports latency", async () => {
    getBackendStates.mockReturnValue([state("primary"), state("backup")]);
    process.env.BACKUP_DATABASE_URL = BACKUP_URL;

    const status = await getDatabaseStatus({ probe: true });

    expect(clientConstructor).toHaveBeenCalledTimes(2);
    expect(clientConnect).toHaveBeenCalledTimes(2);
    expect(status.backends.every(backend => backend.probe?.reachable === true)).toBe(true);
    expect(status.backends.every(backend => typeof backend.probe?.latencyMs === "number")).toBe(true);
    // One-shot dials must be closed, or a probe leaks a pooled connection.
    expect(clientEnd).toHaveBeenCalledTimes(2);
  });

  it("turns a failed probe into data on that hop only", async () => {
    getBackendStates.mockReturnValue([state("primary"), state("backup")]);
    process.env.BACKUP_DATABASE_URL = BACKUP_URL;
    clientConnect
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Your project has exceeded the data transfer quota."));

    const status = await getDatabaseStatus({ probe: true });

    expect(status.backends[0].probe).toMatchObject({ reachable: true, error: null });
    expect(status.backends[1].probe).toMatchObject({
      reachable: false,
      error: "Your project has exceeded the data transfer quota.",
    });
    // A failed dial still has to release the client.
    expect(clientEnd).toHaveBeenCalledTimes(2);

    clientConnect.mockReset();
    clientConnect.mockResolvedValue(undefined);
  });

  it("never exposes credentials or the database name, only the host", async () => {
    getBackendStates.mockReturnValue([state("primary")]);
    const status = await getDatabaseStatus();
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("/neondb");
    expect(status.backends[0].host).toBe("primary.example.neon.tech");
  });

  it("flags a broken connection string as an unprobeable hop, not a crash", async () => {
    getBackendStates.mockReturnValue([state("primary")]);
    process.env.DATABASE_URL = "not a url";

    const status = await getDatabaseStatus({ probe: true });

    expect(status.backends[0].host).toBeNull();
    expect(status.backends[0].probe).toMatchObject({ reachable: false });
  });

  it("reports a single, non-failover chain when only the primary is configured", async () => {
    const status = await getDatabaseStatus();
    expect(status.failoverAvailable).toBe(false);
    expect(status.backends).toHaveLength(1);
  });

  it("reads reconciliation state from the active database", async () => {
    process.env.NOVA_DB_RECONCILE = "on";
    executeRows.mockReturnValue([
      { database_role: "primary", epoch: 7, last_verified_at: "2026-12-01T10:00:00.000Z" },
      { database_role: "backup", epoch: 7, last_verified_at: new Date("2026-12-01T09:59:00.000Z") },
    ]);

    const status = await getDatabaseStatus();

    expect(status.reconciliation.enabled).toBe(true);
    expect(status.reconciliation.readError).toBeNull();
    expect(status.reconciliation.roles).toEqual([
      { role: "primary", epoch: 7, lastVerifiedAt: "2026-12-01T10:00:00.000Z" },
      { role: "backup", epoch: 7, lastVerifiedAt: "2026-12-01T09:59:00.000Z" },
    ]);
  });

  it("reports a missing reconciliation table as a note, not an outage", async () => {
    executeRows.mockImplementation(() => {
      throw new Error('relation "db_reconciliation_state" does not exist');
    });

    const status = await getDatabaseStatus();

    expect(status.reconciliation.roles).toEqual([]);
    expect(status.reconciliation.readError).toContain("does not exist");
    // The rest of the panel still renders.
    expect(status.backends).toHaveLength(1);

    executeRows.mockReturnValue([]);
  });

  it("keeps reconciliation off unless NOVA_DB_RECONCILE is on", async () => {
    process.env.NOVA_DB_RECONCILE = "true";
    const status = await getDatabaseStatus();
    expect(status.reconciliation.enabled).toBe(false);
  });
});

describe("getReplicationStatus", () => {
  it("maps slot rows into streams and asks only about real slots", async () => {
    executeRows.mockReturnValue([
      { slot: "nova_neon_slot", applicationName: "nova_neon_sub", state: "streaming", active: true, lag: "00:00:00.123456" },
      { slot: "nova_backup2_slot", applicationName: null, state: null, active: false, lag: null },
    ]);

    const status = await getReplicationStatus();

    expect(status.readError).toBeNull();
    expect(status.streams).toEqual([
      { slot: "nova_neon_slot", applicationName: "nova_neon_sub", state: "streaming", active: true, lag: "00:00:00.123456" },
      { slot: "nova_backup2_slot", applicationName: null, state: null, active: false, lag: null },
    ]);
    // Neon's provider slots must stay filtered out - they are not our streams.
    // A drizzle `sql` object nests its text under queryChunks[].value, so the
    // query text is only reachable through a serialization, not String().
    const asked = JSON.stringify(executedQuery);
    expect(asked).toContain("pg_replication_slots");
    expect(asked).toContain("wal_proposer_slot");

    executeRows.mockReturnValue([]);
  });

  it("turns a failed catalog read into readError instead of throwing", async () => {
    executeRows.mockImplementation(() => {
      throw new Error("permission denied for table pg_replication_slots");
    });

    const status = await getReplicationStatus();

    expect(status.streams).toEqual([]);
    expect(status.readError).toContain("permission denied");

    executeRows.mockReturnValue([]);
  });

  it("says so when no database is configured", async () => {
    getDbMock.mockResolvedValueOnce(null);

    const status = await getReplicationStatus();

    expect(status).toEqual({ streams: [], readError: "No database configured." });
  });
});

describe("hostOf", () => {
  it("extracts the hostname and nothing else", () => {
    expect(hostOf("postgresql://u:p@db.example.tech:5432/neondb?sslmode=require")).toBe(
      "db.example.tech"
    );
  });

  it("returns null for a value that is not a URL", () => {
    expect(hostOf("")).toBeNull();
    expect(hostOf("postgres://")).toBeNull();
  });
});
