import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import {
  DevStatusPanel,
  devStatusView,
  type DevReplicationData,
  type DevStatusData,
} from "./DevStatusPanel";

const healthyStatus: DevStatusData = {
  activeBackend: "primary",
  backends: [
    { backend: "primary", down: false },
    { backend: "backup", down: true },
    { backend: "backup2", down: false },
  ],
};
const liveReplication: DevReplicationData = {
  streams: [
    { slot: "nova_neon_slot", applicationName: "nova_neon_sub", state: "streaming", active: true, lag: "00:00:00.001234" },
    { slot: "nova_backup2_slot", applicationName: null, state: null, active: false, lag: null },
  ],
  readError: null,
};

// Same minimal window stub as DashboardLayout.verify.test: the node
// environment has no DOM, and the language fallback touches window.
vi.stubGlobal("window", {
  localStorage: { getItem: () => null, setItem: () => {} },
  innerWidth: 1200,
  addEventListener: () => {},
});

describe("DevStatusPanel", () => {
  it("shows serving, per-hop health and every replication stream", () => {
    const html = renderToStaticMarkup(
      <DevStatusPanel
        status={{ data: healthyStatus }}
        replication={{ data: liveReplication }}
      />
    );
    expect(html).toContain('data-testid="dev-serving"');
    expect(html).toContain(">primary<");
    expect(html).toContain("Up");
    expect(html).toContain("Down");
    expect(html).toContain("nova_neon_sub");
    expect(html).toContain("text-emerald-700");
    expect(html).toContain("streaming");
    expect(html).toContain("nova_backup2_slot");
    expect(html).toContain("Off");
    expect(html).toContain("00:00:00.001234");
  });

  it("renders a neutral loading row before either query resolves", () => {
    const html = renderToStaticMarkup(
      <DevStatusPanel status={{}} replication={{}} />
    );
    expect(html).toContain("Loading status");
    expect(html).not.toContain("dev-serving");
  });

  it("surfaces query errors instead of guessing a default", () => {
    const html = renderToStaticMarkup(
      <DevStatusPanel status={{ isError: true }} replication={{ isError: true }} />
    );
    expect(html).toContain("Could not load status.");
    expect(html).not.toContain("dev-serving");
  });

  it("says so when replication reports no streams", () => {
    const html = renderToStaticMarkup(
      <DevStatusPanel
        status={{ data: healthyStatus }}
        replication={{ data: { streams: [], readError: null } }}
      />
    );
    expect(html).toContain("No replication streams");
  });

  it("shows a failed catalog read as a note under the streams", () => {
    const html = renderToStaticMarkup(
      <DevStatusPanel
        status={{ data: healthyStatus }}
        replication={{
          data: {
            streams: [],
            readError: "permission denied for table pg_replication_slots",
          },
        }}
      />
    );
    expect(html).toContain("permission denied for table pg_replication_slots");
  });
});

describe("devStatusView", () => {
  it("maps the two queries into panel rows", () => {
    const view = devStatusView(healthyStatus, liveReplication);
    expect(view.serving).toBe("primary");
    expect(view.health).toEqual([
      { name: "primary", up: true },
      { name: "backup", up: false },
      { name: "backup2", up: true },
    ]);
    expect(view.streams).toEqual([
      {
        key: "nova_neon_slot",
        name: "nova_neon_sub",
        slot: "nova_neon_slot",
        state: "streaming",
        lag: "00:00:00.001234",
      },
      {
        key: "nova_backup2_slot",
        name: "nova_backup2_slot",
        slot: null,
        state: null,
        lag: null,
      },
    ]);
    expect(view.note).toBeNull();
  });

  it("is empty rather than throwing when neither query has data", () => {
    expect(devStatusView(undefined, undefined)).toEqual({
      serving: null,
      health: [],
      streams: [],
      note: null,
    });
  });

  it("keeps a slot's state null while no walsender is attached", () => {
    const view = devStatusView(null, {
      streams: [
        {
          slot: "standby_slot",
          applicationName: null,
          state: "streaming",
          active: false,
          lag: "00:00:00.001",
        },
      ],
      readError: null,
    });
    // A stale "streaming" on an inactive slot must still read as Off.
    expect(view.streams[0]?.state).toBeNull();
    expect(view.streams[0]?.lag).toBe("00:00:00.001");
  });
});
