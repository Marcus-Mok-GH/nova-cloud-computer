import React from "react";
import DashboardLayout from "@/components/DashboardLayout";
import {
  Ban,
  BadgeCheck,
  Bell,
  Bot,
  Check,
  ChevronDown,
  Copy,
  Database,
  Download,
  Eye,
  FileText,
  Folder,
  Loader2,
  MessageSquareText,
  RotateCcw,
  Search,
  ShieldCheck,
  Terminal,
  Trash2,
  Users as UsersIcon,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useLocation } from "wouter";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { DevStatusPanel } from "@/components/DevStatusPanel";
import { MarkdownText } from "@/lib/markdown";
import { formatFileSize } from "@/lib/formatFileSize";
import { pluralize } from "@shared/text";
import { isInternalChatMessage, parsePersistedToolActivity } from "@/lib/chatMessages";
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

/** Copy text to the clipboard; used by the admin inspector's copy buttons.
 * Reports failure honestly instead of claiming success: callers also flip
 * their button to a “Copied” state, so a false success would mislead twice. */
function copyAdminText(text: string, label: string): boolean {
  const fallbackCopy = () => {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    document.body.removeChild(area);
    return copied;
  };
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard
      .writeText(text)
      .then(
        () => toast.success(`${label} copied to clipboard.`),
        () => {
          if (fallbackCopy()) toast.success(`${label} copied to clipboard.`);
          else toast.error(`Couldn't copy the ${label.toLowerCase()} — select it manually.`);
        },
      )
      .catch(() => undefined);
    return true; // outcome is reported async via toast
  }
  const copied = fallbackCopy();
  if (copied) toast.success(`${label} copied to clipboard.`);
  else toast.error(`Couldn't copy the ${label.toLowerCase()} — select it manually.`);
  return copied;
}

/** “Copied” confirmation state that clears its timer on unmount/re-click,
 * so a stale timeout can never set state on an unmounted bubble. */
function useCopiedFlag() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);
  const flash = () => {
    setCopied(true);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };
  return { copied, flash };
}

/** Download text content as a file (admin inspection of workspace files). */
function downloadAdminText(filename: string, content: string, mimeType: string) {
  const url = URL.createObjectURL(
    new Blob([content], { type: mimeType || "text/plain" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

type AdminInspectTab = "chats" | "files";
type AdminFileSort = "updated" | "name" | "size";

/** Lightweight row shapes returned by the paginated inspector endpoints. */
type AdminChatRow = {
  id: string;
  title: string;
  createdAt: Date | string;
  updatedAt: Date | string;
  messageCount: number;
  lastMessagePreview: string | null;
  lastMessageAt: Date | string | null;
};
type AdminFileRow = {
  id: number;
  name: string;
  folderName: string | null;
  mimeType: string;
  sizeBytes: number;
  updatedAt: Date | string;
  preview: string;
};
type AdminMessageRow = {
  id: number;
  role: "user" | "assistant";
  content: string;
  createdAt: Date | string;
};

/** Debounce a search box so the server is queried once typing settles. */
function useDebouncedValue(value: string, delayMs = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/** Shared “load more” footer for the paginated inspector lists. */
function AdminLoadMore({
  shown,
  total,
  isFetching,
  onLoadMore,
  noun,
  error = false,
}: {
  shown: number;
  total: number;
  isFetching: boolean;
  onLoadMore: () => void;
  noun: string;
  error?: boolean;
}) {
  if (total === 0) return null;
  return (
    <div className="mt-3 flex items-center justify-between gap-2">
      <p className="text-[11px] text-muted-foreground">
        Showing {shown.toLocaleString()} of {total.toLocaleString()} {noun}
      </p>
      {shown < total && (
        <button
          type="button"
          onClick={onLoadMore}
          disabled={isFetching}
          className="pill-btn inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] disabled:opacity-60"
        >
          {isFetching && <Loader2 className="size-3 animate-spin" />}
          {error ? "Couldn't load more — Retry" : "Load more"}
        </button>
      )}
    </div>
  );
}

/** One message bubble in the admin chat log, with expand + copy. */
function AdminMessageBubble({
  role,
  content,
  createdAt,
}: {
  role: "user" | "assistant";
  content: string;
  createdAt: Date | string;
}) {
  const [expanded, setExpanded] = useState(false);
  const { copied, flash: flashCopied } = useCopiedFlag();
  const isUser = role === "user";
  const long = content.length > 1200 || content.split("\n").length > 14;
  return (
    <div className="flex flex-col">
      <div
        className={`mb-1 flex items-center gap-2 text-[10px] font-bold uppercase tracking-wide text-muted-foreground ${isUser ? "text-left" : "flex-row-reverse text-right"}`}
      >
        <span>
          {isUser ? "User" : "Nova"} · {formatStamp(createdAt)}
        </span>
        <button
          type="button"
          aria-label="Copy message"
          title="Copy message"
          className="pill-btn inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] normal-case"
          onClick={() => {
            if (copyAdminText(content, "Message")) flashCopied();
          }}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
        {long && (
          <button
            type="button"
            className="pill-btn px-1.5 py-0.5 text-[10px] normal-case"
            onClick={() => setExpanded(value => !value)}
          >
            {expanded ? "Show less" : "Show all"}
          </button>
        )}
      </div>
      <div className="flex w-full">
        {isUser ? (
          <div
            data-message-role="user"
            className={`mr-auto max-w-[92%] whitespace-pre-wrap break-words border border-primary/20 bg-primary px-4 py-3 text-[15px] leading-7 text-primary-foreground shadow-sm sm:max-w-[80%] ${expanded || !long ? "" : "max-h-72 overflow-y-auto"}`}
          >
            {content}
          </div>
        ) : (
          <div
            data-message-role="assistant"
            className={`ml-auto max-w-[92%] border border-border border-s-2 border-s-primary/40 bg-card/65 px-4 py-3 text-[15px] leading-7 shadow-sm dark:border-white/10 dark:bg-white/[0.045] sm:max-w-[80%] ${expanded || !long ? "" : "max-h-96 overflow-y-auto"}`}
          >
            <div className="break-words text-foreground">
              <MarkdownText text={content} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Full content of one workspace file: line numbers, copy, download. */
function AdminFileViewer({
  userId,
  file,
}: {
  userId: number;
  file: {
    id: number;
    name: string;
    folderName: string | null;
    mimeType: string;
    preview: string;
  };
}) {
  const [expanded, setExpanded] = useState(false);
  const { copied, flash: flashCopied } = useCopiedFlag();
  const query = trpc.admin.userFileContent.useQuery(
    { userId, fileId: file.id },
    { retry: false }
  );
  const content = query.data?.content ?? "";
  const shown = query.data ? content : file.preview;
  const lines = shown.split("\n");
  const truncated = lines.length > 120;
  const visibleLines = expanded || !truncated ? lines : lines.slice(0, 120);
  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className="pill-btn inline-flex items-center gap-1 px-2 py-1 text-[11px]"
          onClick={() => {
            if (copyAdminText(shown, "File content")) flashCopied();
          }}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          className="pill-btn inline-flex items-center gap-1 px-2 py-1 text-[11px]"
          disabled={!query.data}
          onClick={() =>
            downloadAdminText(file.name, content, file.mimeType)
          }
        >
          <Download className="size-3" /> Download
        </button>
        {truncated && (
          <button
            type="button"
            className="pill-btn px-2 py-1 text-[11px]"
            onClick={() => setExpanded(value => !value)}
          >
            {expanded
              ? "Show less"
              : `Show all ${lines.length.toLocaleString()} lines`}
          </button>
        )}
        <span className="text-[11px] text-muted-foreground">
          {query.isLoading
            ? "Loading full content…"
            : query.data
              ? `${lines.length.toLocaleString()} lines · ${shown.length.toLocaleString()} chars`
              : "Showing preview — open to load full content"}
        </span>
      </div>
      {query.isError ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
          Couldn't load file content.
          <button
            onClick={() => query.refetch()}
            className="pill-btn px-2.5 py-1 text-[11px]"
          >
            Retry
          </button>
        </div>
      ) : shown ? (
        <div className="mt-2 max-h-[32rem] overflow-auto rounded-lg bg-muted/60 font-mono text-xs leading-5 text-foreground/90">
          <table className="w-full border-collapse">
            <tbody>
              {visibleLines.map((line, index) => (
                <tr key={index} className="align-top hover:bg-muted/80">
                  <td className="w-10 select-none px-2 py-0 text-right text-muted-foreground/70">
                    {index + 1}
                  </td>
                  <td className="whitespace-pre-wrap break-words px-2 py-0">
                    {line || " "}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">(empty file)</p>
      )}
    </div>
  );
}

/** One opened chat: loads message pages on demand, newest page first.
 * Older pages prepend above so the conversation reads top→bottom. Each
 * “Load older” click fetches exactly one page at offset = rows loaded so
 * far (raw count, including hidden internal rows), so paging always
 * advances and never repeats a page. */
export function AdminChatMessages({ userId, chatId }: { userId: number; chatId: string }) {
  const utils = trpc.useUtils();
  const pageSize = 50;
  const [olderMessages, setOlderMessages] = useState<AdminMessageRow[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const loadTokenRef = useRef(0);

  // Fresh chat (or account) starts from the newest page again.
  useEffect(() => {
    loadTokenRef.current += 1;
    setOlderMessages([]);
    setLoadingOlder(false);
    setOlderError(false);
  }, [chatId, userId]);

  const query = trpc.admin.userChatMessages.useQuery(
    { userId, chatId, limit: pageSize, offset: 0 },
    { retry: false }
  );

  const total = query.data?.total ?? 0;
  const newestMessages = (query.data?.messages ?? []) as AdminMessageRow[];
  // Raw loaded count (internal rows included) — this is the server offset.
  const loadedRaw = olderMessages.length + newestMessages.length;
  const hasOlder = loadedRaw < total;

  const messages = useMemo(() => {
    const seen = new Set<number>();
    const merged: AdminMessageRow[] = [];
    for (const m of [...olderMessages, ...newestMessages]) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      merged.push(m);
    }
    return merged.filter(m => !isInternalChatMessage(m.content));
  }, [olderMessages, newestMessages]);

  const loadOlder = async () => {
    if (loadingOlder || !hasOlder) return;
    const token = loadTokenRef.current;
    setLoadingOlder(true);
    setOlderError(false);
    try {
      // An inspector re-opening a user's data must see what is there now,
      // not the previous inspection's cached answer.
      const result = await utils.admin.userChatMessages.fetch({ userId, chatId, limit: pageSize, offset: loadedRaw }, { staleTime: 0 });
      if (token !== loadTokenRef.current) return; // chat changed mid-flight
      const page = result.messages as AdminMessageRow[];
      if (page.length > 0) {
        setOlderMessages(prev => [...page, ...prev]);
      }
    } catch {
      if (token === loadTokenRef.current) setOlderError(true);
    } finally {
      if (token === loadTokenRef.current) setLoadingOlder(false);
    }
  };

  if (query.isError) {
    return (
      <div className="flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
        Couldn't load messages.
        <button onClick={() => query.refetch()} className="pill-btn px-2.5 py-1 text-[11px]">Retry</button>
      </div>
    );
  }
  if (query.isLoading) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" /> Loading messages…
      </div>
    );
  }
  if (messages.length === 0) {
    return <p className="text-xs text-muted-foreground">No messages.</p>;
  }
  return (
    <div>
      {hasOlder && (
        <div className="mb-3 flex justify-center">
          <button
            type="button"
            className="pill-btn inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] disabled:opacity-60"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {loadingOlder && <Loader2 className="size-3 animate-spin" />}
            {olderError
              ? "Couldn't load older messages — Retry"
              : `Load older messages (${loadedRaw.toLocaleString()} of ${total.toLocaleString()} shown)`}
          </button>
        </div>
      )}
      <div className="mx-auto w-full max-w-3xl space-y-3">
        {messages.map(message => {
          const tool =
            message.role === "assistant" ? parsePersistedToolActivity(message.content) : null;
          if (tool) {
            return (
              <div key={message.id} className="flex justify-center">
                <div className="flex items-center gap-2">
                  <div className={toolChipContainerClass(tool, "line")}>
                    <ToolActivityLine activity={tool} />
                  </div>
                  <span className="shrink-0 text-[10px] text-muted-foreground">{formatStamp(message.createdAt)}</span>
                </div>
              </div>
            );
          }
          return (
            <AdminMessageBubble
              key={message.id}
              role={message.role}
              content={message.content}
              createdAt={message.createdAt}
            />
          );
        })}
      </div>
    </div>
  );
}

/** Read-only inspection of one account's chats and workspace files.
 * Lists are server-paginated and searched; chat bodies load only on open,
 * so accounts with thousands of chats/files stay fast and scannable. */
export function AdminUserContent({ userId }: { userId: number }) {
  const [tab, setTab] = useState<AdminInspectTab>("chats");
  const [chatSearch, setChatSearch] = useState("");
  const [fileSearch, setFileSearch] = useState("");
  const [fileSort, setFileSort] = useState<AdminFileSort>("updated");
  const [folderFilter, setFolderFilter] = useState<string>("all");
  const [openFileId, setOpenFileId] = useState<number | null>(null);
  const [openChatId, setOpenChatId] = useState<string | null>(null);

  const debouncedChatSearch = useDebouncedValue(chatSearch);
  const debouncedFileSearch = useDebouncedValue(fileSearch);

  const utils = trpc.useUtils();
  const pageSize = 25;
  // Pages beyond the first, appended as the admin clicks “Load more”.
  // Each fetch asks the server for one page at offset = rows already shown,
  // so the window never grows past the server's per-request limit.
  const [extraChats, setExtraChats] = useState<AdminChatRow[]>([]);
  const [extraFiles, setExtraFiles] = useState<AdminFileRow[]>([]);
  const [loadingMoreChats, setLoadingMoreChats] = useState(false);
  const [loadingMoreFiles, setLoadingMoreFiles] = useState(false);
  const [moreChatsError, setMoreChatsError] = useState(false);
  const [moreFilesError, setMoreFilesError] = useState(false);
  const chatsTokenRef = useRef(0);
  const filesTokenRef = useRef(0);

  useEffect(() => {
    chatsTokenRef.current += 1;
    setExtraChats([]);
    setLoadingMoreChats(false);
    setMoreChatsError(false);
  }, [debouncedChatSearch, userId]);
  useEffect(() => {
    filesTokenRef.current += 1;
    setExtraFiles([]);
    setLoadingMoreFiles(false);
    setMoreFilesError(false);
  }, [debouncedFileSearch, fileSort, folderFilter, userId]);

  const chatsQuery = trpc.admin.userChats.useQuery(
    { userId, search: debouncedChatSearch.trim() || undefined, limit: pageSize, offset: 0 },
    { retry: false, placeholderData: prev => prev }
  );
  const filesQuery = trpc.admin.userFiles.useQuery(
    {
      userId,
      search: debouncedFileSearch.trim() || undefined,
      folder: folderFilter === "all" ? undefined : folderFilter,
      sort: fileSort,
      limit: pageSize,
      offset: 0,
    },
    { retry: false, placeholderData: prev => prev }
  );

  const chats = useMemo(() => {
    const seen = new Set<string>();
    const merged: AdminChatRow[] = [];
    for (const chat of [...((chatsQuery.data?.chats ?? []) as AdminChatRow[]), ...extraChats]) {
      if (seen.has(chat.id)) continue;
      seen.add(chat.id);
      merged.push(chat);
    }
    return merged;
  }, [chatsQuery.data, extraChats]);
  const chatsTotal = chatsQuery.data?.total ?? 0;
  const files = useMemo(() => {
    const seen = new Set<number>();
    const merged: AdminFileRow[] = [];
    for (const file of [...((filesQuery.data?.files ?? []) as AdminFileRow[]), ...extraFiles]) {
      if (seen.has(file.id)) continue;
      seen.add(file.id);
      merged.push(file);
    }
    return merged;
  }, [filesQuery.data, extraFiles]);
  const filesTotal = filesQuery.data?.total ?? 0;
  const folders = filesQuery.data?.folders ?? [];

  const loadMoreChats = async () => {
    if (loadingMoreChats || chats.length >= chatsTotal) return;
    const token = chatsTokenRef.current;
    setLoadingMoreChats(true);
    setMoreChatsError(false);
    try {
      const result = await utils.admin.userChats.fetch({ userId, search: debouncedChatSearch.trim() || undefined, limit: pageSize, offset: chats.length }, { staleTime: 0 });
      if (token !== chatsTokenRef.current) return; // search/account changed mid-flight
      const page = result.chats as AdminChatRow[];
      if (page.length > 0) setExtraChats(prev => [...prev, ...page]);
    } catch {
      if (token === chatsTokenRef.current) setMoreChatsError(true);
    } finally {
      if (token === chatsTokenRef.current) setLoadingMoreChats(false);
    }
  };

  const loadMoreFiles = async () => {
    if (loadingMoreFiles || files.length >= filesTotal) return;
    const token = filesTokenRef.current;
    setLoadingMoreFiles(true);
    setMoreFilesError(false);
    try {
      const result = await utils.admin.userFiles.fetch({ userId, search: debouncedFileSearch.trim() || undefined, folder: folderFilter === "all" ? undefined : folderFilter, sort: fileSort, limit: pageSize, offset: files.length }, { staleTime: 0 });
      if (token !== filesTokenRef.current) return; // filters changed mid-flight
      const page = result.files as AdminFileRow[];
      if (page.length > 0) setExtraFiles(prev => [...prev, ...page]);
    } catch {
      if (token === filesTokenRef.current) setMoreFilesError(true);
    } finally {
      if (token === filesTokenRef.current) setLoadingMoreFiles(false);
    }
  };

  const tabButtonClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
      active
        ? "bg-primary text-primary-foreground"
        : "bg-muted/70 text-muted-foreground hover:text-foreground"
    }`;

  const searchInputClass =
    "w-full rounded-full border border-border bg-card py-2 pl-8 pr-3 text-sm outline-none placeholder:text-muted-foreground/70 focus:border-primary/50 dark:border-white/10";

  return (
    <div className="w-full space-y-4 rounded-2xl bg-muted/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={tabButtonClass(tab === "chats")} onClick={() => setTab("chats")}>
          <MessageSquareText className="size-3.5" /> Chats{" "}
          {chatsQuery.isLoading ? "…" : `(${chatsTotal.toLocaleString()})`}
        </button>
        <button type="button" className={tabButtonClass(tab === "files")} onClick={() => setTab("files")}>
          <FileText className="size-3.5" /> Files{" "}
          {filesQuery.isLoading ? "…" : `(${filesTotal.toLocaleString()})`}
        </button>
        <span className="ms-auto hidden text-[11px] text-muted-foreground sm:block">
          Read-only inspection — admins cannot edit this content.
        </span>
      </div>

      {tab === "chats" ? (
        <div>
          <label className="relative block">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              value={chatSearch}
              onChange={event => setChatSearch(event.target.value)}
              placeholder="Search chats by title or message text…"
              className={searchInputClass}
            />
          </label>
          {chatsQuery.isError ? (
            <div className="mt-3 flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
              Couldn't load chats.
              <button onClick={() => chatsQuery.refetch()} className="pill-btn px-2.5 py-1 text-[11px]">Retry</button>
            </div>
          ) : chatsQuery.isLoading ? (
            <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading chats…
            </div>
          ) : chatsTotal === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">
              {debouncedChatSearch.trim()
                ? `No chats match “${debouncedChatSearch.trim()}”.`
                : "No chats in this workspace."}
            </p>
          ) : (
            <>
              <div className="mt-3 space-y-2">
                {chats.map(chat => {
                  const isOpen = openChatId === chat.id;
                  const preview = chat.lastMessagePreview?.replace(/\s+/g, " ").trim() ?? "";
                  return (
                    <div
                      key={chat.id}
                      className="rounded-xl border border-border bg-card px-3.5 py-2.5 dark:border-white/10 dark:bg-card"
                    >
                      <button
                        type="button"
                        className="flex w-full items-start justify-between gap-3 text-left"
                        onClick={() => setOpenChatId(isOpen ? null : chat.id)}
                        aria-expanded={isOpen}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-semibold leading-snug">{chat.title}</span>
                          <span className="mt-1 block text-xs font-normal text-muted-foreground">
                            {chat.messageCount.toLocaleString()} messages · updated {formatStamp(chat.updatedAt)}
                            {chat.lastMessageAt ? ` · last ${formatStamp(chat.lastMessageAt)}` : ""}
                          </span>
                          {preview && (
                            <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-muted-foreground">
                              “{preview}”
                            </span>
                          )}
                        </span>
                        <ChevronDown
                          className={`mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform ${isOpen ? "rotate-180" : ""}`}
                        />
                      </button>
                      {isOpen && (
                        <div className="mt-3 border-t border-border/70 pt-3 dark:border-white/10">
                          <AdminChatMessages userId={userId} chatId={chat.id} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <AdminLoadMore
                shown={chats.length}
                total={chatsTotal}
                isFetching={loadingMoreChats}
                onLoadMore={() => void loadMoreChats()}
                noun="chats"
                error={moreChatsError}
              />
            </>
          )}
        </div>
      ) : (
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-52 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={fileSearch}
                onChange={event => setFileSearch(event.target.value)}
                placeholder="Search files by name or content…"
                className={searchInputClass}
              />
            </label>
            <select
              value={folderFilter}
              onChange={event => setFolderFilter(event.target.value)}
              aria-label="Filter by folder"
              className="rounded-full border border-border bg-card px-2.5 py-2 text-sm outline-none dark:border-white/10"
            >
              <option value="all">All folders</option>
              {folders.map(folder => (
                <option key={folder} value={folder}>{folder}</option>
              ))}
            </select>
            <select
              value={fileSort}
              onChange={event => setFileSort(event.target.value as AdminFileSort)}
              aria-label="Sort files"
              className="rounded-full border border-border bg-card px-2.5 py-2 text-sm outline-none dark:border-white/10"
            >
              <option value="updated">Recently updated</option>
              <option value="name">Name A–Z</option>
              <option value="size">Largest first</option>
            </select>
          </div>
          {filesQuery.isError ? (
            <div className="mt-3 flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
              Couldn't load files.
              <button onClick={() => filesQuery.refetch()} className="pill-btn px-2.5 py-1 text-[11px]">Retry</button>
            </div>
          ) : filesQuery.isLoading ? (
            <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading files…
            </div>
          ) : filesTotal === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">
              {debouncedFileSearch.trim() || folderFilter !== "all"
                ? "No files match the current search/filter."
                : "No files in this workspace."}
            </p>
          ) : (
            <>
              <ul className="mt-3 space-y-2">
                {files.map(file => {
                  const isOpen = openFileId === file.id;
                  return (
                    <li
                      key={file.id}
                      className="rounded-xl border border-border bg-card px-3.5 py-2.5 dark:border-white/10 dark:bg-card"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="min-w-0 truncate text-sm font-semibold leading-snug">
                          <Folder className="me-1 inline size-3.5 text-muted-foreground" />
                          {file.folderName ? (
                            <span className="text-muted-foreground">{file.folderName}/</span>
                          ) : (
                            ""
                          )}
                          {file.name}
                          <span className="ms-2 text-xs font-normal text-muted-foreground">
                            {formatFileSize(file.sizeBytes, "decimal")} · {file.mimeType} · {formatStamp(file.updatedAt)}
                          </span>
                        </p>
                        <button
                          type="button"
                          onClick={() => setOpenFileId(isOpen ? null : file.id)}
                          className="pill-btn shrink-0 px-2.5 py-1 text-[11px]"
                          aria-expanded={isOpen}
                        >
                          {isOpen ? "Hide" : "View"}
                        </button>
                      </div>
                      {file.preview && !isOpen && (
                        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {file.preview.replace(/\s+/g, " ").trim()}
                        </p>
                      )}
                      {isOpen && <AdminFileViewer userId={userId} file={file} />}
                    </li>
                  );
                })}
              </ul>
              <AdminLoadMore
                shown={files.length}
                total={filesTotal}
                isFetching={loadingMoreFiles}
                onLoadMore={() => void loadMoreFiles()}
                noun="files"
                error={moreFilesError}
              />
            </>
          )}
        </div>
      )}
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
  const markRead = trpc.admin.markApiErrorLogsRead.useMutation({
    onSuccess: async () => {
      await utils.admin.apiErrorLogs.invalidate();
    },
  });

  const logs = logsQuery.data ?? [];
  const unreadCount = logs.filter(log => !log.readAt).length;
  // Viewing the tab means the operator has read these: mark everything
  // currently shown as read once, so the sidebar badge clears instead of
  // pinging forever. New failures after this point arrive unread again.
  const unreadIds = logs.filter(log => !log.readAt).map(log => log.id);
  const unreadKey = unreadIds.join(",");
  const markedKeyRef = useRef("");
  useEffect(() => {
    if (!unreadKey || markedKeyRef.current === unreadKey) return;
    markedKeyRef.current = unreadKey;
    markRead.mutate({ ids: unreadIds });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unreadKey]);

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card dark:border-white/10 dark:bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-4 dark:border-white/5">
        <h2 className="flex items-center gap-2 text-sm font-bold">
          <Bell className="size-4" /> Notifications
          <span className="text-xs font-normal text-muted-foreground">
            {logsQuery.isLoading ? "…" : `${pluralize(logs.length, "failed Nova request")}${unreadCount > 0 ? ` · ${unreadCount} unread` : ""}`}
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
            onClick={() => markRead.mutate({})}
            disabled={unreadCount === 0 || markRead.isPending}
            className="pill-btn px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {markRead.isPending ? <Loader2 className="size-3.5 animate-spin" /> : "Mark all read"}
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
                {!log.readAt && (
                  <span aria-label="Unread" title="Unread" className="size-2 shrink-0 rounded-full bg-red-500" />
                )}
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
      const probed = await utils.admin.databaseStatus.fetch({ probe: true }, { staleTime: 0 });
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
