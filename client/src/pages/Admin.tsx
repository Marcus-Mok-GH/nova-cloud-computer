import React from "react";
import DashboardLayout from "@/components/DashboardLayout";
import {
  Ban,
  BadgeCheck,
  Bell,
  Bot,
  Database,
  Eye,
  FileText,
  Loader2,
  MessageSquareText,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
  Users as UsersIcon,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useLocation } from "wouter";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { DevStatusPanel } from "@/components/DevStatusPanel";
import { MarkdownText } from "@/lib/markdown";
import { formatFileSize } from "@/lib/formatFileSize";
import { pluralize } from "@shared/text";
import {
  AGENT_MODE_MESSAGE_PREFIX,
  FOLLOW_UP_MESSAGE_PREFIX,
  SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX,
  parsePersistedToolActivity,
} from "@/lib/chatMessages";
import {
  ToolActivityLine,
  toolChipContainerClass,
} from "@/lib/toolActivityLine";
import NotFound from "./NotFound";

function formatDay(value: Date | string | undefined) {
  if (!value) return "-";
  return new Date(value).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatStamp(value: Date | string | undefined) {
  if (!value) return "-";
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const ACCOUNT_FILTERS = [
  { key: "all", label: "All" },
  { key: "admins", label: "Admins" },
  { key: "standard", label: "Standard" },
  { key: "banned", label: "Banned" },
] as const;

type AccountFilter = (typeof ACCOUNT_FILTERS)[number]["key"];

/** Filter chip plus search text, applied to the Accounts list. */
function filterAccounts<
  T extends {
    role: string;
    bannedAt: Date | null;
    email: string | null;
    name: string | null;
  },
>(accounts: T[], filter: AccountFilter, search: string): T[] {
  const term = search.trim().toLowerCase();
  return accounts.filter(account => {
    // Developers count as admins here; they share the same console access.
    if (
      filter === "admins" &&
      account.role !== "admin" &&
      account.role !== "developer"
    )
      return false;
    if (filter === "standard" && account.role !== "user") return false;
    if (filter === "banned" && !account.bannedAt) return false;
    return (
      !term ||
      (account.email ?? "").toLowerCase().includes(term) ||
      (account.name ?? "").toLowerCase().includes(term)
    );
  });
}

/** Read-only inspection of one account's chats and workspace files. */
export function AdminUserContent({ userId }: { userId: number }) {
  const [openFileId, setOpenFileId] = useState<number | null>(null);

  const chatsQuery = trpc.admin.userChats.useQuery(
    { userId },
    { retry: false }
  );
  const filesQuery = trpc.admin.userFiles.useQuery(
    { userId },
    { retry: false }
  );
  const fileContentQuery = trpc.admin.userFileContent.useQuery(
    { userId, fileId: openFileId ?? 0 },
    { enabled: openFileId !== null, retry: false }
  );

  const chats = chatsQuery.data ?? [];
  const files = filesQuery.data ?? [];

  return (
    <div className="w-full space-y-5 rounded-2xl bg-muted/40 p-4">
      <div>
        <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <MessageSquareText className="size-3.5" /> Chats{" "}
          {chatsQuery.isLoading ? "…" : `(${chats.length})`}
        </p>
        {chatsQuery.isError ? (
          <div className="mt-2 flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
            Couldn't load chats.
            <button
              onClick={() => chatsQuery.refetch()}
              className="pill-btn px-2.5 py-1 text-[11px]"
            >
              Retry
            </button>
          </div>
        ) : chatsQuery.isLoading ? (
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" /> Loading chats…
          </div>
        ) : chats.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No chats in this workspace.
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {chats.map(chat => {
              // Internal bookkeeping rows (specialist acceptance state) are never rendered;
              // tool activity rows are kept and shown as compact chips below.
              const messages = chat.messages.filter(
                message =>
                  !message.content.startsWith(
                    SPECIALIST_ACCEPTANCE_MESSAGE_PREFIX
                  ) &&
                  !message.content.startsWith(AGENT_MODE_MESSAGE_PREFIX) &&
                  !message.content.startsWith(FOLLOW_UP_MESSAGE_PREFIX)
              );
              return (
                <details
                  key={chat.id}
                  className="rounded-xl border border-border bg-card px-3 py-2 dark:border-white/10 dark:bg-card"
                >
                  <summary className="cursor-pointer text-sm font-semibold">
                    {chat.title}
                    <span className="ms-2 text-xs font-normal text-muted-foreground">
                      {messages.length} messages · {formatStamp(chat.updatedAt)}
                    </span>
                  </summary>
                  <div className="mt-2.5 space-y-2.5">
                    {messages.length === 0 && (
                      <p className="text-xs text-muted-foreground">
                        No messages.
                      </p>
                    )}
                    {messages.map(message => {
                      const tool =
                        message.role === "assistant"
                          ? parsePersistedToolActivity(message.content)
                          : null;
                      if (tool) {
                        return (
                          <div
                            key={message.id}
                            className="ml-auto flex w-fit items-center gap-2"
                          >
                            <div
                              className={toolChipContainerClass(tool, "line")}
                            >
                              <ToolActivityLine activity={tool} />
                            </div>
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {formatStamp(message.createdAt)}
                            </span>
                          </div>
                        );
                      }
                      const isUser = message.role === "user";
                      return (
                        <div key={message.id} className="flex flex-col">
                          <p
                            className={`mb-1 text-[10px] font-bold uppercase tracking-wide text-muted-foreground ${isUser ? "text-left" : "text-right"}`}
                          >
                            {isUser ? "User" : "Nova"} ·{" "}
                            {formatStamp(message.createdAt)}
                          </p>
                          <div className="flex w-full">
                            {isUser ? (
                              <div
                                data-message-role="user"
                                className="mr-auto max-h-64 max-w-[92%] overflow-y-auto whitespace-pre-wrap break-words border border-primary/20 bg-primary px-3.5 py-2.5 text-sm leading-6 text-primary-foreground shadow-sm sm:max-w-[75%]"
                              >
                                {message.content}
                              </div>
                            ) : (
                              <div
                                data-message-role="assistant"
                                className="ml-auto max-h-80 max-w-[92%] overflow-y-auto border border-border border-s-2 border-s-primary/40 bg-card/65 px-3.5 py-2.5 text-sm leading-6 shadow-sm dark:border-white/10 dark:bg-white/[0.045] sm:max-w-[75%]"
                              >
                                <div className="break-words text-foreground">
                                  <MarkdownText text={message.content} />
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </details>
              );
            })}
          </div>
        )}
      </div>

      <div>
        <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <FileText className="size-3.5" /> Files{" "}
          {filesQuery.isLoading ? "…" : `(${files.length})`}
        </p>
        {filesQuery.isError ? (
          <div className="mt-2 flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
            Couldn't load files.
            <button
              onClick={() => filesQuery.refetch()}
              className="pill-btn px-2.5 py-1 text-[11px]"
            >
              Retry
            </button>
          </div>
        ) : filesQuery.isLoading ? (
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" /> Loading files…
          </div>
        ) : files.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No files in this workspace.
          </p>
        ) : (
          <ul className="mt-2 space-y-2">
            {files.map(file => {
              const isOpen = openFileId === file.id;
              return (
                <li
                  key={file.id}
                  className="rounded-xl border border-border bg-card px-3 py-2 dark:border-white/10 dark:bg-card"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 truncate text-sm font-semibold">
                      {file.folderName ? (
                        <span className="text-muted-foreground">
                          {file.folderName}/
                        </span>
                      ) : (
                        ""
                      )}
                      {file.name}
                      <span className="ms-2 text-xs font-normal text-muted-foreground">
                        {formatFileSize(file.sizeBytes, "decimal")} · {file.mimeType} ·{" "}
                        {formatStamp(file.updatedAt)}
                      </span>
                    </p>
                    <button
                      onClick={() => setOpenFileId(isOpen ? null : file.id)}
                      className="pill-btn shrink-0 px-2.5 py-1 text-[11px]"
                    >
                      {isOpen ? "Hide" : "View"}
                    </button>
                  </div>
                  {isOpen &&
                    (fileContentQuery.isError ? (
                      <div className="mt-2 flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
                        Couldn't load file content.
                        <button
                          onClick={() => fileContentQuery.refetch()}
                          className="pill-btn px-2.5 py-1 text-[11px]"
                        >
                          Retry
                        </button>
                      </div>
                    ) : (
                      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-3 text-xs text-foreground/90">
                        {fileContentQuery.isLoading
                          ? "Loading…"
                          : fileContentQuery.data?.content ||
                            file.preview ||
                            "(empty file)"}
                      </pre>
                    ))}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Notification tab: failed Nova-model API requests, newest first. */
export function AdminApiErrorNotifications() {
  const utils = trpc.useUtils();
  const logsQuery = trpc.admin.apiErrorLogs.useQuery(
    { limit: 100 },
    { retry: false, refetchInterval: 60_000 }
  );
  const clearLogs = trpc.admin.clearApiErrorLogs.useMutation({
    onSuccess: async result => {
      await utils.admin.apiErrorLogs.invalidate();
      toast.success(
        result.cleared > 0
          ? `Cleared ${pluralize(result.cleared, "API error notification")}.`
          : "API error log is already empty."
      );
    },
    onError: error => {
      toast.error(error.message || "Could not clear notifications.");
    },
  });

  const logs = logsQuery.data ?? [];

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card dark:border-white/10 dark:bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-4 dark:border-white/5">
        <h2 className="flex items-center gap-2 text-sm font-bold">
          <Bell className="size-4" /> Notifications
          <span className="text-xs font-normal text-muted-foreground">
            {logsQuery.isLoading ? "…" : pluralize(logs.length, "failed Nova request")}
          </span>
        </h2>
        <div className="flex items-center gap-2">
          <button
            onClick={() => logsQuery.refetch()}
            className="pill-btn px-3 py-1.5 text-xs"
          >
            Refresh
          </button>
          <button
            onClick={() => {
              if (window.confirm("Clear all Nova API error notifications? This cannot be undone.")) {
                clearLogs.mutate();
              }
            }}
            disabled={logs.length === 0 || clearLogs.isPending}
            className="pill-btn px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {clearLogs.isPending ? <Loader2 className="size-3.5 animate-spin" /> : "Clear"}
          </button>
        </div>
      </div>
      {logsQuery.isError ? (
        <div className="flex items-center gap-2 px-5 py-8 text-xs text-red-600 dark:text-red-400">
          Couldn't load API error notifications.
          <button onClick={() => logsQuery.refetch()} className="pill-btn px-2.5 py-1 text-[11px]">
            Retry
          </button>
        </div>
      ) : logsQuery.isLoading ? (
        <div className="flex items-center justify-center gap-2 px-5 py-10 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading notifications…
        </div>
      ) : logs.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">
          No failed Nova-model API requests. New failures appear here automatically.
        </p>
      ) : (
        <ul className="divide-y divide-border dark:divide-white/5">
          {logs.map(log => (
            <li key={log.id} className="px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-700 dark:bg-red-500/10 dark:text-red-300">
                  {log.statusCode}
                </span>
                <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {log.method} {log.endpoint}
                </span>
                <span className="rounded-full bg-primary/10 px-2 py-0.5 font-mono text-[10px] font-bold text-primary">
                  {log.modelId}
                </span>
                {log.errorCode && (
                  <span className="font-mono text-[10px] text-muted-foreground">{log.errorCode}</span>
                )}
                <span className="ms-auto text-[11px] text-muted-foreground">{formatStamp(log.createdAt)}</span>
              </div>
              <p className="mt-2 break-words text-sm text-foreground/90">{log.errorMessage}</p>
              <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                owner #{log.ownerId}
                {log.errorKind ? ` · ${log.errorKind}` : ""}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Database backend health for the failover chain. The routing view costs no I/O
 * (it reads the pool's in-memory state), while "Probe now" dials each hop once
 * and may therefore wake a suspended compute - so it is a deliberate click.
 */
export function AdminDatabaseStatus() {
  const [probing, setProbing] = useState(false);
  const statusQuery = trpc.admin.databaseStatus.useQuery(
    { probe: false },
    { retry: false, refetchInterval: 60_000 }
  );
  const utils = trpc.useUtils();

  const probeNow = async () => {
    setProbing(true);
    try {
      // A separate call rather than a query-cache swap: the probed result is a
      // point-in-time answer and must not become the cached "current" view.
      const probed = await utils.admin.databaseStatus.fetch({ probe: true });
      utils.admin.databaseStatus.setData({ probe: false }, probed);
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : "Could not probe the databases."
      );
    } finally {
      setProbing(false);
    }
  };

  const status = statusQuery.data;
  const backends = status?.backends ?? [];

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card dark:border-white/10 dark:bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-4 dark:border-white/5">
        <h2 className="flex items-center gap-2 text-sm font-bold">
          <Database className="size-4" /> Database
        </h2>
        <div className="flex items-center gap-2">
          <button
            onClick={() => statusQuery.refetch()}
            className="pill-btn px-3 py-1.5 text-xs"
          >
            Refresh
          </button>
          <button
            onClick={() => void probeNow()}
            disabled={probing}
            className="pill-btn flex items-center gap-1.5 px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {probing && <Loader2 className="size-3.5 animate-spin" />}
            Probe now
          </button>
        </div>
      </div>

      {statusQuery.isError ? (
        <div className="flex items-center gap-2 px-5 py-8 text-xs text-red-600 dark:text-red-400">
          Couldn't load database status.
          <button
            onClick={() => statusQuery.refetch()}
            className="pill-btn px-2.5 py-1 text-[11px]"
          >
            Retry
          </button>
        </div>
      ) : statusQuery.isLoading || !status ? (
        <div className="flex items-center justify-center gap-2 px-5 py-10 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading database status…
        </div>
      ) : (
        <div className="space-y-4 px-5 py-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <p>
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Serving from{" "}
              </span>
              <span
                data-testid="admin-database-active"
                className="font-mono font-bold text-primary"
              >
                {status.activeBackend}
              </span>
            </p>
            <p className="text-xs text-muted-foreground">
              {status.failoverAvailable
                ? `${pluralize(backends.length, "configured database")} in the failover chain`
                : "Single database - no failover configured"}
            </p>
          </div>

          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border dark:divide-white/5 dark:border-white/10">
            {backends.map(backend => {
              const probed = backend.probe;
              // Cooldown means the pool is skipping a hop that is probably
              // unreachable; "down" with no cooldown and no probe is still a
              // routing fact worth showing. A failed probe is the hard answer.
              const unavailable = probed ? !probed.reachable : backend.down;
              const label = probed
                ? probed.reachable
                  ? "Reachable"
                  : "Unavailable"
                : backend.down
                  ? "Unavailable"
                  : "Available";
              return (
                <li key={backend.backend} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-bold">
                      {backend.backend}
                    </span>
                    {backend.active && (
                      <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary">
                        serving
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
                        unavailable
                          ? "bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-300"
                          : "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300"
                      }`}
                    >
                      {label}
                    </span>
                    {backend.host && (
                      <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {backend.host}
                      </span>
                    )}
                    {probed && (
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {probed.latencyMs}ms
                      </span>
                    )}
                    {backend.cooldownRemainingMs > 0 && (
                      <span className="ms-auto text-[11px] text-muted-foreground">
                        skipped for {Math.ceil(backend.cooldownRemainingMs / 1000)}s
                      </span>
                    )}
                  </div>
                  {(backend.lastError || probed?.error) && (
                    <p className="mt-1 break-words font-mono text-[10px] text-muted-foreground">
                      {probed?.error ?? backend.lastError}
                      {backend.lastErrorAt && !probed?.error
                        ? ` · ${formatStamp(new Date(backend.lastErrorAt))}`
                        : ""}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>

          <div className="rounded-xl bg-muted/40 px-4 py-3 text-xs">
            <p className="font-semibold uppercase tracking-wide text-muted-foreground">
              Reconciliation
            </p>
            {status.reconciliation.roles.length === 0 ? (
              <p className="mt-1 text-muted-foreground">
                {status.reconciliation.enabled
                  ? "No reconciliation state recorded on the active database yet."
                  : "Reconciliation is off (NOVA_DB_RECONCILE is not \"on\")."}
                {status.reconciliation.readError
                  ? ` ${status.reconciliation.readError}`
                  : ""}
              </p>
            ) : (
              <ul className="mt-1 space-y-1">
                {status.reconciliation.roles.map(role => (
                  <li key={role.role} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold">{role.role}</span>
                    <span className="text-muted-foreground">epoch {role.epoch}</span>
                    <span className="text-muted-foreground">
                      last verified {formatStamp(role.lastVerifiedAt)}
                    </span>
                  </li>
                ))}
                {!status.reconciliation.enabled && (
                  <li className="text-muted-foreground">
                    Reconciliation is off - after a failback the two databases are
                    not merged automatically.
                  </li>
                )}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The Dev ops card: serving, per-hop health, and the logical-replication
 * streams - the facts the plan menu's developer-only Dev row jumps here for.
 * Shares `databaseStatus`'s cache key with the Database card above (one
 * request, two observers) and refetches on the same 60s cadence.
 */
function DevStatusCard() {
  const status = trpc.admin.databaseStatus.useQuery(
    { probe: false },
    { retry: false, refetchInterval: 60_000 }
  );
  const replication = trpc.admin.replicationStatus.useQuery(undefined, {
    retry: false,
    refetchInterval: 60_000,
  });
  return (
    <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-card dark:border-white/10 dark:bg-card">
      <div className="border-b border-border px-5 py-4 dark:border-white/5">
        <h2 className="flex items-center gap-2 text-sm font-bold">
          <Terminal className="size-4" /> Dev status
        </h2>
      </div>
      <div className="px-5 pb-5 pt-4">
        <DevStatusPanel status={status} replication={replication} />
      </div>
    </div>
  );
}

export default function Admin() {
  const { loading, user } = useAuth();
  const utils = trpc.useUtils();
  const [location, setLocation] = useLocation();
  const [pendingUserId, setPendingUserId] = useState<number | null>(null);
  const [inspectingUserId, setInspectingUserId] = useState<number | null>(null);
  // The active tab follows the URL so the sidebar Notifications entry can link
  // straight here (and back/forward keeps the tab in sync).
  const onNotificationsRoute = location.replace(/\/+$/, "") === "/app/admin/notifications";
  const onDatabaseRoute = location.replace(/\/+$/, "") === "/app/admin/database";
  const routeTab: "accounts" | "notifications" | "database" = onNotificationsRoute
    ? "notifications"
    : onDatabaseRoute
      ? "database"
      : "accounts";
  const [activeTab, setActiveTab] = useState<"accounts" | "notifications" | "database">(routeTab);
  useEffect(() => {
    setActiveTab(routeTab);
  }, [routeTab]);
  const [pendingAction, setPendingAction] = useState<
    "role" | "ban" | "delete" | null
  >(null);
  const [accountFilter, setAccountFilter] = useState<AccountFilter>("all");
  const [accountSearch, setAccountSearch] = useState("");

  const isConsoleOperator =
    user?.role === "admin" || user?.role === "developer";

  const overviewQuery = trpc.admin.overview.useQuery(undefined, {
    enabled: isConsoleOperator,
    retry: false,
  });
  const usersQuery = trpc.admin.users.useQuery(undefined, {
    enabled: isConsoleOperator,
    retry: false,
  });
  const errorCountQuery = trpc.admin.apiErrorLogs.useQuery(
    { limit: 100 },
    { enabled: isConsoleOperator, retry: false, refetchInterval: 60_000 }
  );

  const invalidateAdminData = async () =>
    Promise.all([
      utils.admin.overview.invalidate(),
      utils.admin.users.invalidate(),
    ]);
  const settlePending = () => {
    setPendingUserId(null);
    setPendingAction(null);
  };

  const setUserRole = trpc.admin.setUserRole.useMutation({
    onMutate: variables => {
      setPendingUserId(variables.userId);
      setPendingAction("role");
    },
    onSuccess: async result => {
      settlePending();
      await invalidateAdminData();
      toast.success(
        `${result.user.email ?? "That account"} is now ${result.user.role === "admin" ? "an admin" : "a standard user"}.`
      );
    },
    onError: error => {
      settlePending();
      toast.error(error.message || "Could not change that role.");
    },
  });

  const setUserBanned = trpc.admin.setUserBanned.useMutation({
    onMutate: variables => {
      setPendingUserId(variables.userId);
      setPendingAction("ban");
    },
    onSuccess: async result => {
      settlePending();
      await invalidateAdminData();
      toast.success(
        result.user.bannedAt
          ? `${result.user.email ?? "That account"} is banned and has been signed out.`
          : `${result.user.email ?? "That account"} can sign in again.`
      );
    },
    onError: error => {
      settlePending();
      toast.error(error.message || "Could not update that ban.");
    },
  });

  const deleteUser = trpc.admin.deleteUser.useMutation({
    onMutate: variables => {
      setPendingUserId(variables.userId);
      setPendingAction("delete");
    },
    onSuccess: async () => {
      settlePending();
      await invalidateAdminData();
      toast.success("Account deleted along with its workspace data.");
    },
    onError: error => {
      settlePending();
      toast.error(error.message || "Could not delete that account.");
    },
  });

  if (loading)
    return (
      <DashboardLayout>
        <div className="flex min-h-[70vh] items-center justify-center">
          <Loader2 className="animate-spin text-muted-foreground" />
        </div>
      </DashboardLayout>
    );
  if (!isConsoleOperator) return <NotFound />;

  const totals = overviewQuery.data?.totals;
  const users = usersQuery.data ?? [];
  const otherActiveAdmins = users.filter(
    account =>
      (account.role === "admin" || account.role === "developer") &&
      !account.bannedAt &&
      account.id !== user.id
  ).length;

  const filteredUsers = filterAccounts(users, accountFilter, accountSearch);
  const filtering = accountFilter !== "all" || accountSearch !== "";

  const stats = [
    {
      icon: <UsersIcon className="size-4" />,
      label: "Accounts",
      value: totals?.users,
    },
    {
      icon: <BadgeCheck className="size-4" />,
      label: "Admins",
      value: totals?.admins,
    },
    {
      icon: <MessageSquareText className="size-4" />,
      label: "Chats",
      value: totals?.chats,
    },
    {
      icon: <MessageSquareText className="size-4" />,
      label: "Messages",
      value: totals?.messages,
    },
    {
      icon: <Bot className="size-4" />,
      label: "Active agent runs",
      value: totals?.activeAgentRuns,
    },
    {
      icon: <Zap className="size-4" />,
      label: "Telegram linked",
      value: totals?.telegramLinked,
    },
  ] as const;

  return (
    <DashboardLayout>
      <section className="mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:py-12">
        <div className="flex items-center gap-3">
          <div className="grid size-11 place-items-center rounded-2xl bg-primary/10 text-primary">
            <ShieldCheck className="size-5" />
          </div>
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight">
              Admin console
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              System health and account management for this Nova deployment.
            </p>
          </div>
        </div>

        <div className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {stats.map(stat => (
            <div
              key={stat.label}
              className="rounded-2xl border border-border bg-card p-4 dark:border-white/10 dark:bg-card"
            >
              <div className="flex items-center gap-2 text-muted-foreground">
                {stat.icon}
                <span className="text-xs font-semibold">{stat.label}</span>
              </div>
              <p className="mt-2 text-2xl font-extrabold tracking-tight">
                {stat.value ?? "…"}
              </p>
            </div>
          ))}
        </div>

        <div role="tablist" aria-label="Admin sections" className="mt-8 flex flex-wrap gap-2">
          <button
            role="tab"
            aria-selected={activeTab === "accounts"}
            onClick={() => setLocation("/app/admin")}
            className={`pill-btn px-4 py-2 text-sm ${activeTab === "accounts" ? "pill-btn-primary" : ""}`}
          >
            Accounts
          </button>
          <button
            role="tab"
            aria-selected={activeTab === "database"}
            onClick={() => setLocation("/app/admin/database")}
            className={`pill-btn flex items-center gap-2 px-4 py-2 text-sm ${activeTab === "database" ? "pill-btn-primary" : ""}`}
          >
            <Database className="size-4" />
            Database
          </button>
          <button
            role="tab"
            aria-selected={activeTab === "notifications"}
            onClick={() => setLocation("/app/admin/notifications")}
            className={`pill-btn flex items-center gap-2 px-4 py-2 text-sm ${activeTab === "notifications" ? "pill-btn-primary" : ""}`}
          >
            <Bell className="size-4" />
            Notifications
            {(errorCountQuery.data?.length ?? 0) > 0 && (
              <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-red-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
                {errorCountQuery.data?.length}
              </span>
            )}
          </button>
        </div>

        {activeTab === "notifications" ? (
          <div role="tabpanel" className="mt-4">
            <AdminApiErrorNotifications />
          </div>
        ) : activeTab === "database" ? (
          <div role="tabpanel" className="mt-4">
            <AdminDatabaseStatus />
            <DevStatusCard />
          </div>
        ) : (
          <>
        <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-card dark:border-white/10 dark:bg-card">
          <div className="flex items-center justify-between border-b border-border px-5 py-4 dark:border-white/5">
            <h2 className="text-sm font-bold">Accounts</h2>
            <span className="text-xs text-muted-foreground">
              {filtering
                ? `${filteredUsers.length} of ${users.length}`
                : `${users.length} total`}
            </span>
          </div>
          {users.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3 dark:border-white/5">
              {ACCOUNT_FILTERS.map(option => (
                <button
                  key={option.key}
                  onClick={() => setAccountFilter(option.key)}
                  aria-pressed={accountFilter === option.key}
                  className={`pill-btn px-3 py-1.5 text-xs ${accountFilter === option.key ? "pill-btn-primary" : ""}`}
                >
                  {option.label}
                </button>
              ))}
              <input
                type="search"
                value={accountSearch}
                onChange={event => setAccountSearch(event.target.value)}
                placeholder="Search email or name"
                aria-label="Search accounts by email or name"
                className="min-w-0 flex-1 rounded-full border border-border bg-background px-3 py-1.5 text-xs outline-none focus:border-primary sm:max-w-64 dark:border-white/10"
              />
            </div>
          )}
          {usersQuery.isLoading ? (
            <div className="flex items-center justify-center gap-2 px-5 py-10 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading accounts…
            </div>
          ) : users.length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-muted-foreground">
              No accounts yet.
            </p>
          ) : filteredUsers.length === 0 ? (
            <div className="px-5 py-10 text-center text-sm text-muted-foreground">
              <p>No accounts match this filter.</p>
              <button
                onClick={() => {
                  setAccountFilter("all");
                  setAccountSearch("");
                }}
                className="pill-btn mt-3 px-3 py-1.5 text-xs"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <ul className="divide-y divide-border dark:divide-white/5">
              {filteredUsers.map(account => {
                const isSelf = account.id === user.id;
                const busy = pendingUserId === account.id;
                const canChangeRole = !isSelf || otherActiveAdmins > 0;
                return (
                  <li
                    key={account.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"
                  >
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-sm font-semibold">
                        <span className="min-w-0 shrink truncate">
                          {account.email ??
                            account.name ??
                            `Account #${account.id}`}
                        </span>
                        {account.role === "admin" && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary">
                            admin
                          </span>
                        )}
                        {account.role === "developer" && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary">
                            developer
                          </span>
                        )}
                        {isSelf && (
                          <span className="shrink-0 text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
                            you
                          </span>
                        )}
                        {account.bannedAt && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-700 dark:bg-red-500/10 dark:text-red-300">
                            banned
                          </span>
                        )}
                      </p>
                      <p
                        className={`mt-1 text-xs text-muted-foreground ${account.bannedAt ? "line-through decoration-red-400/60" : ""}`}
                      >
                        Joined {formatDay(account.createdAt)} · Last signed in{" "}
                        {formatStamp(account.lastSignedIn)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        onClick={() =>
                          setInspectingUserId(
                            inspectingUserId === account.id ? null : account.id
                          )
                        }
                        title={
                          inspectingUserId === account.id
                            ? "Hide this account's chats and files"
                            : "Inspect this account's chats and files"
                        }
                        className="pill-btn px-3 py-1.5 text-xs"
                      >
                        {inspectingUserId === account.id ? (
                          <>
                            <Eye className="size-3.5" /> Close
                          </>
                        ) : (
                          <>
                            <Eye className="size-3.5" /> Inspect
                          </>
                        )}
                      </button>
                      {account.role !== "developer" && (
                        <button
                          onClick={() =>
                            setUserRole.mutate({
                              userId: account.id,
                              role: account.role === "admin" ? "user" : "admin",
                            })
                          }
                          disabled={!canChangeRole || busy}
                          title={
                            !canChangeRole && isSelf
                              ? "You are the only active admin - promote someone else before demoting yourself."
                              : account.role === "admin"
                                ? "Demote to standard user"
                                : "Promote to admin"
                          }
                          className="pill-btn px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {busy && pendingAction === "role" ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : account.role === "admin" ? (
                            "Demote"
                          ) : (
                            "Promote"
                          )}
                        </button>
                      )}
                      <button
                        onClick={() =>
                          setUserBanned.mutate({
                            userId: account.id,
                            banned: !account.bannedAt,
                          })
                        }
                        disabled={isSelf || busy}
                        title={
                          isSelf
                            ? "You cannot ban your own account here."
                            : account.bannedAt
                              ? "Unban this account"
                              : "Ban this account and sign it out"
                        }
                        className="pill-btn px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busy && pendingAction === "ban" ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : account.bannedAt ? (
                          <>
                            <RotateCcw className="size-3.5" /> Unban
                          </>
                        ) : (
                          <>
                            <Ban className="size-3.5" /> Ban
                          </>
                        )}
                      </button>
                      <button
                        onClick={() => {
                          if (
                            window.confirm(
                              `Permanently delete ${account.email ?? "this account"} and all of its workspace data? This cannot be undone.`
                            )
                          )
                            deleteUser.mutate({ userId: account.id });
                        }}
                        disabled={isSelf || busy}
                        title={
                          isSelf
                            ? "You cannot delete your own account here."
                            : "Permanently delete this account"
                        }
                        className="pill-btn px-3 py-1.5 text-xs text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-500/10"
                      >
                        {busy && pendingAction === "delete" ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <>
                            <Trash2 className="size-3.5" /> Delete
                          </>
                        )}
                      </button>
                    </div>
                    {inspectingUserId === account.id && (
                      <AdminUserContent userId={account.id} />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="mt-6 rounded-2xl border border-border bg-card dark:border-white/10 dark:bg-card">
          <div className="border-b border-border px-5 py-4 dark:border-white/5">
            <h2 className="text-sm font-bold">Recent agent runs</h2>
          </div>
          {(overviewQuery.data?.recentAgentRuns ?? []).length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-muted-foreground">
              No agent VM runs recorded yet.
            </p>
          ) : (
            <ul className="divide-y divide-border dark:divide-white/5">
              {(overviewQuery.data?.recentAgentRuns ?? []).map(run => (
                <li
                  key={run.id}
                  className="flex items-center justify-between gap-3 px-5 py-3.5"
                >
                  <p className="min-w-0 truncate text-sm text-foreground/90">
                    {run.task}
                  </p>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatStamp(run.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
          </>
        )}
      </section>
    </DashboardLayout>
  );
}
