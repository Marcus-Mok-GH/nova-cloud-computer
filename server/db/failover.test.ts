import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FAILOVER_COOLDOWN_MS,
  FailoverPool,
  failoverCooldownMsFromEnv,
} from "./failover";

function makePool(overrides: Partial<Record<"query" | "connect" | "end", unknown>> = {}) {
  const client = { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
  return {
    query: vi.fn().mockResolvedValue({ rows: [{ ok: 1 }] }),
    connect: vi.fn(async () => client),
    end: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    client,
    ...overrides,
  };
}

const transientError = () => Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
const integrityError = () => Object.assign(new Error("duplicate key"), { code: "23505" });

describe("FailoverPool", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-06T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("serves queries from the primary while it is healthy", async () => {
    const primary = makePool();
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    const result = await pool.query("select 1");

    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(primary.query).toHaveBeenCalledTimes(1);
    expect(backup.query).not.toHaveBeenCalled();
    expect(pool.activeBackend).toBe("primary");
  });

  it("fails over to the backup on a transient error and retries there", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    const result = await pool.query("select 1");

    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(backup.query).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("backup");
  });

  it("fails over when Neon suspends the primary for a plan quota", async () => {
    const dataTransferQuota = () =>
      new Error(
        "Your project has exceeded the data transfer quota. Upgrade your plan to increase limits."
      );
    const primary = makePool({ query: vi.fn().mockRejectedValue(dataTransferQuota()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    const result = await pool.query("select 1");

    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(backup.query).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("backup");
  });

  it("fails over on a compute-time quota error nested in the cause chain", async () => {
    const computeTimeQuota = new Error(
      "Your account or project has exceeded the compute time quota. Upgrade your plan to increase limits."
    );
    const wrapped = Object.assign(new Error("server closed the connection unexpectedly"), {
      code: "ECONNRESET",
      cause: computeTimeQuota,
    });
    const primary = makePool({ query: vi.fn().mockRejectedValue(wrapped) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    await pool.query("select 1");

    expect(backup.query).toHaveBeenCalledTimes(1);
  });

  it("keeps routing to the backup for the cooldown window", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    await pool.query("select 1");
    await pool.query("select 2");

    expect(primary.query).toHaveBeenCalledTimes(1);
    expect(backup.query).toHaveBeenCalledTimes(2);
  });

  it("returns to the primary once the cooldown expires", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValueOnce(transientError()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    await pool.query("select 1");
    expect(pool.activeBackend).toBe("backup");

    vi.advanceTimersByTime(60_001);
    await pool.query("select 1");

    expect(primary.query).toHaveBeenCalledTimes(2);
    expect(pool.activeBackend).toBe("primary");
  });
  it("parks a quota-dead primary far longer than the normal cooldown", async () => {
    const quota = () =>
      new Error(
        "Your project has exceeded the data transfer quota. Upgrade your plan to increase limits."
      );
    const primary = makePool({ query: vi.fn().mockRejectedValueOnce(quota()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    await pool.query("select 1");
    expect(pool.activeBackend).toBe("backup");

    // The normal cooldown has expired, but a quota cannot recover this
    // quickly - the primary must stay parked instead of eating a doomed
    // dial on the next request.
    vi.advanceTimersByTime(60_001);
    await pool.query("select 1");
    expect(primary.query).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("backup");

    vi.advanceTimersByTime(30 * 60 * 1000);
    await pool.query("select 1");
    expect(primary.query).toHaveBeenCalledTimes(2);
    expect(pool.activeBackend).toBe("primary");
  });

  it("does not fail over on non-transient errors", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(integrityError()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    await expect(pool.query("insert ...")).rejects.toMatchObject({ code: "23505" });
    expect(backup.query).not.toHaveBeenCalled();
    expect(pool.activeBackend).toBe("primary");
  });

  it("connect() fails over the same way as query()", async () => {
    const primary = makePool({ connect: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    const client = await pool.connect();

    expect(backup.connect).toHaveBeenCalledTimes(1);
    expect(client.release).toBeTypeOf("function");
    expect(pool.activeBackend).toBe("backup");
  });

  it("creates the backup pool lazily, only on first failover", async () => {
    const primary = makePool();
    const backupFactory = vi.fn(() => makePool());
    const pool = new FailoverPool({ primary, backup: backupFactory, cooldownMs: 60_000 });

    await pool.query("select 1");
    expect(backupFactory).not.toHaveBeenCalled();
  });

  it("end() drains both pools", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    await pool.query("select 1");
    await pool.end();

    expect(primary.end).toHaveBeenCalledTimes(1);
    expect(backup.end).toHaveBeenCalledTimes(1);
  });
});

describe("FailoverPool second standby (BACKUP2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-06T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fails over to the second backup when the backup is also down", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      backup: () => backup,
      backup2: () => backup2,
      cooldownMs: 60_000,
    });

    const result = await pool.query("select 1");

    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(backup2.query).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("backup2");
  });

  it("skips the backup during its cooldown and re-probes it after it expires", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      backup: () => backup,
      backup2: () => backup2,
      cooldownMs: 60_000,
    });

    await pool.query("select 1");
    await pool.query("select 2");
    // the backup was tried once, failed, and is cooling: straight to backup2
    expect(backup.query).toHaveBeenCalledTimes(1);
    expect(backup2.query).toHaveBeenCalledTimes(2);
    expect(pool.activeBackend).toBe("backup2");

    backup.query.mockResolvedValue({ rows: [{ ok: 1 }] });
    vi.advanceTimersByTime(60_001);
    const result = await pool.query("select 3");
    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(backup.query).toHaveBeenCalledTimes(2);
    expect(pool.activeBackend).toBe("backup");
  });

  it("surfaces an error when every configured hop is down", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const pool = new FailoverPool({
      primary,
      backup: () => backup,
      backup2: () => backup2,
      cooldownMs: 60_000,
    });

    await expect(pool.query("select 1")).rejects.toThrow("connection reset");
    expect(backup2.query).toHaveBeenCalledTimes(1);
  });

  it("still surfaces the backup error when no second backup is configured", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const pool = new FailoverPool({ primary, backup: () => backup, cooldownMs: 60_000 });

    await expect(pool.query("select 1")).rejects.toThrow("connection reset");
    expect(pool.activeBackend).toBe("backup");
  });

  it("connect() walks the same chain as query()", async () => {
    const primary = makePool({ connect: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ connect: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      backup: () => backup,
      backup2: () => backup2,
      cooldownMs: 60_000,
    });

    const client = await pool.connect();

    expect(client).toBeDefined();
    expect(backup2.connect).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("backup2");
  });

  it("creates the second backup pool only once the backup has actually failed", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const backup2 = makePool();
    const factory = vi.fn(() => backup2);
    const pool = new FailoverPool({
      primary,
      backup: () => backup,
      backup2: factory,
      cooldownMs: 60_000,
    });

    await pool.query("select 1"); // primary fails, backup serves
    await pool.query("select 2"); // still on the backup
    expect(factory).not.toHaveBeenCalled();

    backup.query.mockRejectedValueOnce(transientError());
    await pool.query("select 3"); // backup fails now -> second backup spins up
    expect(factory).toHaveBeenCalledTimes(1);
    expect(backup2.query).toHaveBeenCalledTimes(1);
  });

  it("drains all three pools on end()", async () => {
    // Both standbys are lazy: walk the whole chain once so all three pools exist.
    const primary = makePool({ query: vi.fn().mockRejectedValueOnce(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValueOnce(transientError()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      backup: () => backup,
      backup2: () => backup2,
      cooldownMs: 60_000,
    });
    await pool.query("select 1");
    await pool.end();

    expect(primary.end).toHaveBeenCalledTimes(1);
    expect(backup.end).toHaveBeenCalledTimes(1);
    expect(backup2.end).toHaveBeenCalledTimes(1);
  });

  it("reports one state per configured hop, with the failing hop's error", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const pool = new FailoverPool({
      primary,
      backup: () => backup,
      backup2: () => makePool(),
      cooldownMs: 60_000,
    });

    await pool.query("select 1");
    const states = pool.backendStates;

    expect(states.map(state => state.backend)).toEqual([
      "primary",
      "backup",
      "backup2",
    ]);
    expect(states[0]).toMatchObject({
      configured: true,
      down: true,
      cooldownRemainingMs: 60_000,
      lastError: "connection reset",
    });
    expect(states[0].lastErrorAt).toBe(Date.now());
    // The hop that answered is healthy and has no error on record.
    expect(states[1]).toMatchObject({ down: false, cooldownRemainingMs: 0, lastError: null });
    expect(states[2].configured).toBe(true);
  });

  it("marks the second backup unconfigured when no factory is given", () => {
    const pool = new FailoverPool({
      primary: makePool(),
      backup: () => makePool(),
      cooldownMs: 60_000,
    });

    const backup2 = pool.backendStates.find(state => state.backend === "backup2");
    expect(backup2?.configured).toBe(false);
  });

  it("never records a non-transient error, because it never fails over", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(integrityError()) });
    const pool = new FailoverPool({
      primary,
      backup: () => makePool(),
      cooldownMs: 60_000,
    });

    await expect(pool.query("select 1")).rejects.toThrow("duplicate key");
    expect(pool.backendStates[0]).toMatchObject({
      down: false,
      lastError: null,
    });
  });
});

describe("failoverCooldownMsFromEnv", () => {
  afterEach(() => {
    delete process.env.NOVA_DB_FAILOVER_COOLDOWN_MS;
  });

  it("uses the default when unset or invalid", () => {
    expect(failoverCooldownMsFromEnv()).toBe(DEFAULT_FAILOVER_COOLDOWN_MS);
    process.env.NOVA_DB_FAILOVER_COOLDOWN_MS = "not-a-number";
    expect(failoverCooldownMsFromEnv()).toBe(DEFAULT_FAILOVER_COOLDOWN_MS);
    process.env.NOVA_DB_FAILOVER_COOLDOWN_MS = "-5";
    expect(failoverCooldownMsFromEnv()).toBe(DEFAULT_FAILOVER_COOLDOWN_MS);
  });

  it("honours a positive override", () => {
    process.env.NOVA_DB_FAILOVER_COOLDOWN_MS = "5000";
    expect(failoverCooldownMsFromEnv()).toBe(5000);
  });
});

describe("FailoverPool with a long standby chain (BACKUP..BACKUP5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-06T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const chain = (pools: ReturnType<typeof makePool>[]) =>
    pools.slice(1).map((pool, index) => ({
      backend: index === 0 ? ("backup" as const) : (`backup${index + 1}` as const),
      create: () => pool,
    }));

  it("walks the whole chain when every earlier hop fails transiently", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const standbys = [1, 2, 3, 4].map(() =>
      makePool({ query: vi.fn().mockRejectedValue(transientError()) })
    );
    const last = makePool();
    const pools = [primary, ...standbys, last];
    const pool = new FailoverPool({ primary, standbys: chain(pools), cooldownMs: 60_000 });

    const result = await pool.query("select 1");

    expect(result).toEqual({ rows: [{ ok: 1 }] });
    for (const standby of [...standbys, last]) expect(standby.query).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("backup5");
  });

  it("reports one state per hop, with the cooldown and error of every failed hop", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      standbys: [
        { backend: "backup", create: () => backup },
        { backend: "backup2", create: () => backup2 },
      ],
      cooldownMs: 60_000,
    });

    await pool.query("select 1");
    const states = pool.backendStates;

    expect(states.map(state => state.backend)).toEqual(["primary", "backup", "backup2"]);
    expect(states.every(state => state.configured)).toBe(true);
    expect(states[0]).toMatchObject({ down: true, cooldownRemainingMs: 60_000, lastError: "connection reset" });
    expect(states[1]).toMatchObject({ down: true, cooldownRemainingMs: 60_000, lastError: "connection reset" });
    expect(states[2]).toMatchObject({ down: false, cooldownRemainingMs: 0, lastError: null });
  });

  it("skips every cooling hop and only probes the primary again after the cooldown", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup3 = makePool();
    const pool = new FailoverPool({
      primary,
      standbys: [
        { backend: "backup", create: () => backup },
        { backend: "backup2", create: () => backup2 },
        { backend: "backup3", create: () => backup3 },
      ],
      cooldownMs: 60_000,
    });

    await pool.query("select 1");
    await pool.query("select 2");
    // Primary, backup and backup2 each failed once; backup3 answers both.
    expect(backup.query).toHaveBeenCalledTimes(1);
    expect(backup2.query).toHaveBeenCalledTimes(1);
    expect(backup3.query).toHaveBeenCalledTimes(2);
    expect(pool.activeBackend).toBe("backup3");

    vi.advanceTimersByTime(60_001);
    primary.query.mockResolvedValue({ rows: [{ ok: 1 }] });
    const result = await pool.query("select 3");
    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(pool.activeBackend).toBe("primary");
    expect(backup3.query).toHaveBeenCalledTimes(2);
  });

  it("lets the last hop answer even while its own cooldown runs", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const pool = new FailoverPool({
      primary,
      standbys: [
        { backend: "backup", create: () => backup },
        { backend: "backup2", create: () => backup2 },
      ],
      cooldownMs: 60_000,
    });

    await expect(pool.query("select 1")).rejects.toThrow("connection reset");
    await expect(pool.query("select 2")).rejects.toThrow("connection reset");
    // Two cooling standbys: the last one is the only hop left to try.
    expect(backup2.query).toHaveBeenCalledTimes(2);
  });

  it("creates each standby pool lazily, only once the hop is actually needed", async () => {
    const primary = makePool();
    const factories = [vi.fn(() => makePool()), vi.fn(() => makePool()), vi.fn(() => makePool())];
    const pool = new FailoverPool({
      primary,
      standbys: factories.map((create, index) => ({
        backend: index === 0 ? ("backup" as const) : (`backup${index + 1}` as const),
        create,
      })),
      cooldownMs: 60_000,
    });

    await pool.query("select 1");
    for (const factory of factories) expect(factory).not.toHaveBeenCalled();
  });

  it("drains every created pool on end(), never the ones that were never created", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValueOnce(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValueOnce(transientError()) });
    const backup2 = makePool();
    const never = makePool();
    const pool = new FailoverPool({
      primary,
      standbys: [
        { backend: "backup", create: () => backup },
        { backend: "backup2", create: () => backup2 },
        { backend: "backup3", create: () => never },
      ],
      cooldownMs: 60_000,
    });
    await pool.query("select 1");
    await pool.end();

    expect(primary.end).toHaveBeenCalledTimes(1);
    expect(backup.end).toHaveBeenCalledTimes(1);
    expect(backup2.end).toHaveBeenCalledTimes(1);
    expect(never.end).not.toHaveBeenCalled();
  });

  it("never fails over on a non-transient error from a standby", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(integrityError()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      standbys: [
        { backend: "backup", create: () => backup },
        { backend: "backup2", create: () => backup2 },
      ],
      cooldownMs: 60_000,
    });

    await expect(pool.query("insert ...")).rejects.toMatchObject({ code: "23505" });
    expect(backup2.query).not.toHaveBeenCalled();
  });

  it("fails over past a standby that is behind the latest migration (42703)", async () => {
    // A standby restored from an older snapshot lacks the columns the
    // newest migrations added, so Drizzle selects fail with 42703 while a
    // bare health probe still succeeds. That hop must not poison the
    // chain: the next standby answers instead.
    const undefinedColumn = () =>
      Object.assign(new Error('column "timezone" does not exist'), { code: "42703" });
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(undefinedColumn()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      standbys: [
        { backend: "backup", create: () => backup },
        { backend: "backup2", create: () => backup2 },
      ],
      cooldownMs: 60_000,
    });

    const result = await pool.query("select ...");

    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(backup2.query).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("backup2");
    // The drifted hop is marked down for the cooldown, like any other
    // unusable backend, so it is not retried on the very next query.
    expect(pool.backendStates.find(state => state.backend === "backup")?.down).toBe(true);
  });

  it("still surfaces 42703 when the drifted standby is the last hop", async () => {
    const undefinedColumn = Object.assign(new Error('column "timezone" does not exist'), {
      code: "42703",
    });
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(undefinedColumn) });
    const pool = new FailoverPool({
      primary,
      standbys: [{ backend: "backup", create: () => backup }],
      cooldownMs: 60_000,
    });

    await expect(pool.query("select ...")).rejects.toMatchObject({ code: "42703" });
    expect(backup.query).toHaveBeenCalledTimes(1);
  });

  it("fires onFailover once and onPrimaryRecovered once across a full outage and recovery", async () => {
    const onFailover = vi.fn();
    const onPrimaryRecovered = vi.fn();
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup2 = makePool();
    const pool = new FailoverPool({
      primary,
      standbys: [
        { backend: "backup", create: () => backup },
        { backend: "backup2", create: () => backup2 },
      ],
      cooldownMs: 60_000,
      onFailover,
      onPrimaryRecovered,
    });

    await pool.query("select 1");
    await pool.query("select 2");
    expect(onFailover).toHaveBeenCalledTimes(1);
    expect(onPrimaryRecovered).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_001);
    primary.query.mockResolvedValue({ rows: [{ ok: 1 }] });
    await pool.query("select 3");
    expect(onPrimaryRecovered).toHaveBeenCalledTimes(1);
    expect(onFailover).toHaveBeenCalledTimes(1);
  });

  it("holds failback while the primary is not caught up, then returns when the gate opens", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const gate = vi.fn().mockResolvedValue(false);
    const pool = new FailoverPool({
      primary,
      standbys: [{ backend: "backup", create: () => backup }],
      cooldownMs: 60_000,
      primaryCaughtUp: gate,
    });

    await pool.query("select 1"); // failover: primary down, backup serving
    expect(pool.activeBackend).toBe("backup");
    expect(gate).not.toHaveBeenCalled(); // never consulted before a recovery candidate exists

    vi.advanceTimersByTime(60_001);
    primary.query.mockResolvedValue({ rows: [{ ok: 1 }] });
    await pool.query("select 2"); // gate says not caught up: stay on backup
    expect(gate).toHaveBeenCalledTimes(1);
    expect(primary.query).toHaveBeenCalledTimes(1); // only the original failing attempt
    expect(pool.activeBackend).toBe("backup");

    await pool.query("select 3"); // verdict cached within the cooldown window
    expect(gate).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_001);
    gate.mockResolvedValue(true);
    await pool.query("select 4"); // caught up: traffic returns to the primary
    expect(gate).toHaveBeenCalledTimes(2);
    expect(primary.query).toHaveBeenCalledTimes(2);
    expect(pool.activeBackend).toBe("primary");
  });

  it("treats a throwing gate as not caught up instead of failing the query", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const pool = new FailoverPool({
      primary,
      standbys: [{ backend: "backup", create: () => backup }],
      cooldownMs: 60_000,
      primaryCaughtUp: vi.fn().mockRejectedValue(new Error("gate dial failed")),
    });

    await pool.query("select 1");
    vi.advanceTimersByTime(60_001);
    primary.query.mockResolvedValue({ rows: [{ ok: 1 }] });
    const result = await pool.query("select 2");
    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(pool.activeBackend).toBe("backup");
  });

  it("reports the serving standby (not the unchecked primary candidate) before the gate has passed", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    const gate = vi.fn().mockResolvedValue(false);
    const pool = new FailoverPool({
      primary,
      standbys: [{ backend: "backup", create: () => backup }],
      cooldownMs: 60_000,
      primaryCaughtUp: gate,
    });

    await pool.query("select 1"); // failover: backup serving, primary cooling down
    vi.advanceTimersByTime(60_001); // primary becomes a routing candidate again
    // The gate has never run, so nothing has proven catch-up: the pool
    // must still name the standby as serving. The old fast path reported
    // "primary" here, and callers trusted that name as proof.
    expect(pool.activeBackend).toBe("backup");
    expect(gate).not.toHaveBeenCalled();
    // The gate receives the confirmed serving standby's backend name.
    primary.query.mockResolvedValue({ rows: [{ ok: 1 }] });
    await pool.query("select 2");
    expect(gate).toHaveBeenCalledWith("backup");
    expect(pool.activeBackend).toBe("backup");
  });

  it("shares one in-flight gate proof across concurrent operations", async () => {
    const primary = makePool({ query: vi.fn().mockRejectedValue(transientError()) });
    const backup = makePool();
    let resolveGate: (v: boolean) => void = () => undefined;
    const gate = vi.fn(
      () => new Promise<boolean>(resolve => { resolveGate = resolve; })
    );
    const pool = new FailoverPool({
      primary,
      standbys: [{ backend: "backup", create: () => backup }],
      cooldownMs: 60_000,
      primaryCaughtUp: gate,
    });

    await pool.query("select 1"); // failover: backup serving
    vi.advanceTimersByTime(60_001);
    primary.query.mockResolvedValue({ rows: [{ ok: 1 }] });

    // Two operations race the same cooldown window while the gate proof
    // is still pending: only one proof may run, and both operations must
    // observe its verdict.
    const first = pool.query("select 2");
    const second = pool.query("select 3");
    expect(gate).toHaveBeenCalledTimes(1);
    resolveGate(true);
    await Promise.all([first, second]);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(pool.activeBackend).toBe("primary");
  });
});
