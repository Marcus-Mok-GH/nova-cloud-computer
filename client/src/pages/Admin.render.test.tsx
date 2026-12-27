import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import Admin from "./Admin";

let authState: { loading: boolean; user: { id: number; role: "user" | "admin" } | null };
let mockPath = "/app/admin";
let databaseStatusData: unknown;

const databaseStatusFetch = vi.fn(async () => databaseStatusData);

vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: () => {} }, innerWidth: 1200, addEventListener: () => {} });

vi.mock("@/_core/hooks/useAuth", () => ({ useAuth: () => authState }));
vi.mock("@/contexts/ThemeContext", () => ({ useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), switchable: true }) }));
vi.mock("./NotFound", () => ({ default: () => <div>404</div> }));
vi.mock("wouter", () => ({ useLocation: () => [mockPath, vi.fn()], useSearch: () => "", Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      setUsername: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
      onboarding: { useQuery: () => ({ data: { completed: true, source: null, useCase: null, experience: null } }) },
    },
    usage: { status: { useQuery: () => ({ data: undefined, isLoading: false }) } },
    // The header's plan badge reads this; the layout renders on every page.
    billing: { subscription: { useQuery: () => ({ data: { plan: "free" } }) } },
    useUtils: () => ({
      admin: {
        overview: { invalidate: vi.fn() },
        users: { invalidate: vi.fn() },
        apiErrorLogs: { invalidate: vi.fn() },
        userChats: { fetch: vi.fn(async () => ({ chats: [], total: 0 })) },
        userFiles: { fetch: vi.fn(async () => ({ files: [], total: 0, folders: [] })) },
        userChatMessages: { fetch: vi.fn(async () => ({ messages: [], total: 0 })) },
        databaseStatus: { fetch: databaseStatusFetch, setData: vi.fn() },
      },
    }),
    admin: {
      overview: { useQuery: () => ({ data: { totals: { users: 2, admins: 1, chats: 3, messages: 12, projects: 1, tasks: 4, automations: 0, workspaces: 2, telegramLinked: 1, activeAgentRuns: 0 }, recentUsers: [], recentAgentRuns: [] }, isLoading: false }) },
      users: { useQuery: () => ({ data: [
        { id: 1, name: "Owner", email: "owner@example.com", role: "admin", bannedAt: null, createdAt: new Date("2026-09-01"), lastSignedIn: new Date("2026-09-15") },
        { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: new Date("2026-09-14"), createdAt: new Date("2026-09-10"), lastSignedIn: new Date("2026-09-14") },
      ], isLoading: false }) },
      setUserRole: { useMutation: () => ({ mutate: vi.fn() }) },
      setUserBanned: { useMutation: () => ({ mutate: vi.fn() }) },
      deleteUser: { useMutation: () => ({ mutate: vi.fn() }) },
      userChats: { useQuery: () => ({ data: { chats: [], total: 0 }, isLoading: false }) },
      userChatMessages: { useQuery: () => ({ data: { messages: [], total: 0 }, isLoading: false }) },
      userFiles: { useQuery: () => ({ data: { files: [], total: 0, folders: [] }, isLoading: false }) },
      userFileContent: { useQuery: () => ({ data: undefined, isLoading: false }) },
      apiErrorLogs: { useQuery: () => ({ data: [], isLoading: false, refetch: vi.fn() }) },
      clearApiErrorLogs: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      markApiErrorLogsRead: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      databaseStatus: {
        useQuery: () => ({
          data: databaseStatusData,
          isLoading: databaseStatusData === undefined,
          isError: false,
          refetch: vi.fn(),
        }),
      },
      replicationStatus: {
        useQuery: () => ({
          data: {
            streams: [
              { slot: "nova_neon_slot", applicationName: "nova_neon_sub", state: "streaming", active: true, lag: "00:00:00.001" },
              { slot: "nova_backup2_slot", applicationName: "nova_backup2_sub", state: "streaming", active: true, lag: "00:00:00.002" },
            ],
            readError: null,
          },
          isLoading: false,
          isError: false,
        }),
      },
    },
  },
}));

function setAuth(user: { id: number; role: "user" | "admin" } | null) {
  authState = { loading: false, user };
}

describe("Admin console page", () => {
  it("renders the overview and account list for an admin", () => {
    setAuth({ id: 1, role: "admin" });
    mockPath = "/app/admin";
    const markup = renderToStaticMarkup(<Admin />);
    expect(markup).toContain("Admin console");
    expect(markup).toContain("owner@example.com");
    expect(markup).toContain("helper@example.com");
    expect(markup).toContain("Promote");
    expect(markup).toContain("Ban");
    expect(markup).toContain("Delete");
    expect(markup).toContain("banned");
    expect(markup).toContain("Inspect");
  });

  it("keeps every dense row wrappable so no phone width overflows", () => {
    // Measured at 390/360/320px: the tab strip needs 396px, the account
    // action cluster 378px and the notifications header 349px - each wider
    // than a phone card, so all three must wrap instead of clipping.
    setAuth({ id: 1, role: "admin" });
    mockPath = "/app/admin";
    const markup = renderToStaticMarkup(<Admin />);
    expect(markup).toMatch(/role="tablist"[^>]*flex flex-wrap/);
    expect(markup).toContain("flex flex-wrap items-center gap-1.5");
    // The email truncates inside its own span (a truncate on the flex
    // container itself never ellipsizes) and the badges stay pinned.
    expect(markup).toContain('<span class="min-w-0 shrink truncate">');
    mockPath = "/app/admin/notifications";
    const notif = renderToStaticMarkup(<Admin />);
    expect(notif).toMatch(
      /flex flex-wrap items-center justify-between gap-2 border-b/
    );
  });

  it("hides the console behind the 404 page for non-admins and signed-out visitors", () => {
    mockPath = "/app/admin";
    setAuth({ id: 2, role: "user" });
    expect(renderToStaticMarkup(<Admin />)).toContain("404");
    setAuth(null);
    expect(renderToStaticMarkup(<Admin />)).toContain("404");
  });

  it("opens the notifications tab straight from the /app/admin/notifications route", () => {
    setAuth({ id: 1, role: "admin" });
    mockPath = "/app/admin/notifications";
    const markup = renderToStaticMarkup(<Admin />);
    expect(markup).toContain('role="tabpanel"');
    expect(markup).toContain("failed Nova request");
  });

  it("opens the accounts tab on the plain /app/admin route", () => {
    setAuth({ id: 1, role: "admin" });
    mockPath = "/app/admin";
    const markup = renderToStaticMarkup(<Admin />);
    expect(markup).not.toContain('role="tabpanel"');
    expect(markup).toContain("total");
  });

  it("opens the database tab straight from the /app/admin/database route", () => {
    setAuth({ id: 1, role: "admin" });
    mockPath = "/app/admin/database";
    databaseStatusData = {
      activeBackend: "backup",
      failoverAvailable: true,
      backends: [
        { backend: "primary", configured: true, down: true, cooldownRemainingMs: 30_000, lastError: "connection reset", lastErrorAt: Date.now(), active: false, host: "primary.example.tech", probe: null },
        { backend: "backup", configured: true, down: false, cooldownRemainingMs: 0, lastError: null, lastErrorAt: null, active: true, host: "backup.example.tech", probe: null },
        { backend: "backup6", configured: true, down: false, cooldownRemainingMs: 0, lastError: null, lastErrorAt: null, active: false, host: "backup6.example.tech", probe: null },
        { backend: "backup7", configured: true, down: false, cooldownRemainingMs: 0, lastError: null, lastErrorAt: null, active: false, host: "backup7.example.tech", probe: null },
        { backend: "backup8", configured: true, down: false, cooldownRemainingMs: 0, lastError: null, lastErrorAt: null, active: false, host: "backup8.example.tech", probe: null },
        { backend: "backup9", configured: true, down: false, cooldownRemainingMs: 0, lastError: null, lastErrorAt: null, active: false, host: "backup9.example.tech", probe: null },
        { backend: "backup10", configured: true, down: false, cooldownRemainingMs: 0, lastError: null, lastErrorAt: null, active: false, host: "backup10.example.tech", probe: null },
      ],
      reconciliation: { enabled: false, roles: [], readError: null },
    };

    const markup = renderToStaticMarkup(<Admin />);

    expect(markup).toContain('role="tabpanel"');
    // Which database is serving, and the fact that one is unavailable.
    expect(markup).toContain('data-testid="admin-database-active"');
    expect(markup).toContain("backup");
    expect(markup).toContain("Unavailable");
    expect(markup).toContain("Available");
    expect(markup).toContain("primary.example.tech");
    expect(markup).toContain("connection reset");
    expect(markup).toContain("serving");
    // The sixth standby is listed like every other configured hop.
    expect(markup).toContain("backup6");
    expect(markup).toContain("backup6.example.tech");
    // Backups 7-10 are listed like every other configured hop.
    expect(markup).toContain("backup7");
    expect(markup).toContain("backup7.example.tech");
    expect(markup).toContain("backup8");
    expect(markup).toContain("backup8.example.tech");
    expect(markup).toContain("backup9");
    expect(markup).toContain("backup9.example.tech");
    expect(markup).toContain("backup10");
    expect(markup).toContain("backup10.example.tech");
    // Reconciliation is off and says why that matters.
    expect(markup).toContain("Reconciliation is off");
    // The Dev ops card rides along on the database tab.
    expect(markup).toContain("Dev status");
    expect(markup).toContain('data-testid="dev-serving"');
    expect(markup).toContain("nova_neon_sub");
    expect(markup).toContain("streaming");

    databaseStatusData = undefined;
  });
});
