/**
 * Admin console data access. Every function here is reached only through
 * `adminProcedure`, which rejects any caller whose role is not `admin`.
 */
import { and, asc, count, desc, eq, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb } from "./db";
import { INTERNAL_MESSAGE_PREFIXES } from "@shared/const";
import {
  agentVmRuns,
  automations,
  chatMessages,
  chats,
  projects,
  tasks,
  telegramBotSettings,
  users,
  workspaceFiles,
  workspaceFolders,
  workspaces,
} from "../drizzle/schema";

export type AdminManagedUser = {
  id: number;
  name: string | null;
  email: string | null;
  role: "user" | "admin" | "developer";
  bannedAt: Date | null;
  createdAt: Date;
  lastSignedIn: Date;
};

const managedUserColumns = {
  id: users.id,
  name: users.name,
  email: users.email,
  role: users.role,
  bannedAt: users.bannedAt,
  createdAt: users.createdAt,
  lastSignedIn: users.lastSignedIn,
};

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Nova can't reach your workspace data right now. Please try again shortly.");
  return db;
}

/** Every registered account, newest first, without internal identifiers. */
export async function listUsersForAdmin(): Promise<AdminManagedUser[]> {
  const db = await requireDb();
  const rows = await db
    .select(managedUserColumns)
    .from(users)
    .orderBy(desc(users.createdAt));
  return rows as AdminManagedUser[];
}

/** System-wide counts plus recent activity for the admin overview cards. */
export async function getAdminOverview() {
  const db = await requireDb();

  const [
    [usersTotal],
    [adminsTotal],
    [chatsTotal],
    [messagesTotal],
    [projectsTotal],
    [tasksTotal],
    [automationsTotal],
    [workspacesTotal],
    [telegramLinkedTotal],
    [activeAgentRuns],
  ] = await Promise.all([
    db.select({ value: count() }).from(users),
    db.select({ value: count() }).from(users).where(eq(users.role, "admin")),
    db.select({ value: count() }).from(chats),
    db.select({ value: count() }).from(chatMessages),
    db.select({ value: count() }).from(projects),
    db.select({ value: count() }).from(tasks),
    db.select({ value: count() }).from(automations),
    db.select({ value: count() }).from(workspaces),
    db.select({ value: count() }).from(telegramBotSettings),
    db.select({ value: count() }).from(agentVmRuns).where(inArray(agentVmRuns.status, ["queued", "running"])),
  ]);

  const recentUsers = await db
    .select(managedUserColumns)
    .from(users)
    .orderBy(desc(users.createdAt))
    .limit(5);

  const recentAgentRuns = await db
    .select({
      id: agentVmRuns.id,
      task: agentVmRuns.task,
      status: agentVmRuns.status,
      createdAt: agentVmRuns.createdAt,
    })
    .from(agentVmRuns)
    .orderBy(desc(agentVmRuns.createdAt))
    .limit(5);

  return {
    totals: {
      users: usersTotal?.value ?? 0,
      admins: adminsTotal?.value ?? 0,
      chats: chatsTotal?.value ?? 0,
      messages: messagesTotal?.value ?? 0,
      projects: projectsTotal?.value ?? 0,
      tasks: tasksTotal?.value ?? 0,
      automations: automationsTotal?.value ?? 0,
      workspaces: workspacesTotal?.value ?? 0,
      telegramLinked: telegramLinkedTotal?.value ?? 0,
      activeAgentRuns: activeAgentRuns?.value ?? 0,
    },
    recentUsers: recentUsers as AdminManagedUser[],
    recentAgentRuns,
  };
}

/** The current rank of one account, or undefined if the id is unknown. Used to
 * protect the fixed developer rank from console changes. */
export async function getUserRoleForAdmin(userId: number): Promise<"user" | "admin" | "developer" | undefined> {
  const db = await requireDb();
  const [row] = await db.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.role;
}

/** Promote or demote an account. Returns the updated row, or undefined if the id is unknown. */
export async function setUserRoleForAdmin(userId: number, role: "user" | "admin") {
  const db = await requireDb();
  const [updated] = await db
    .update(users)
    .set({ role, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning(managedUserColumns);
  return updated as AdminManagedUser | undefined;
}

/** Number of other console operators (admins or developers) who could keep the
 * console running - banned accounts do not count, since they cannot sign in to
 * help. */
export async function countOtherActiveAdmins(userId: number): Promise<number> {
  const db = await requireDb();
  const [row] = await db
    .select({ total: count() })
    .from(users)
    .where(and(inArray(users.role, ["admin", "developer"]), isNull(users.bannedAt), ne(users.id, userId)));
  return Number(row?.total ?? 0);
}

/** Ban or unban an account. Banned accounts are signed out and cannot sign back
 * in or use the Telegram bot. Returns the updated row, or undefined if unknown. */
export async function setUserBannedForAdmin(userId: number, banned: boolean) {
  const db = await requireDb();
  const [updated] = await db
    .update(users)
    .set({ bannedAt: banned ? new Date() : null, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning(managedUserColumns);
  return updated as AdminManagedUser | undefined;
}

/** Delete an account and all of its workspace data (chats, files, automations)
 * via cascade. The Neon Auth identity itself is managed by Neon and is not
 * removed; a banned identity that signs in again is simply rejected. */
export async function deleteUserForAdmin(userId: number) {
  const db = await requireDb();
  const [deleted] = await db.delete(users).where(eq(users.id, userId)).returning({ id: users.id });
  return !!deleted;
}

// ---------------------------------------------------------------------------
// Admin content inspection
//
// Read-only visibility into another account's chats and workspace files.
// Reached only through `adminProcedure`, so every caller is a verified admin.
// ---------------------------------------------------------------------------

/** Default/max chats per page in the admin inspector (lightweight rows only). */
const ADMIN_INSPECT_CHATS_PAGE = 25;
const ADMIN_INSPECT_CHATS_MAX = 100;
/** Messages per page when one chat is opened. */
const ADMIN_INSPECT_MESSAGES_PAGE = 50;
const ADMIN_INSPECT_MESSAGES_MAX = 200;
/** Default/max files per page in the admin inspector. */
const ADMIN_INSPECT_FILES_PAGE = 25;
const ADMIN_INSPECT_FILES_MAX = 100;
/** Characters of text shown inline before a file needs to be opened fully. */
const ADMIN_INSPECT_PREVIEW_CHARS = 400;
/** Characters of the last-message preview shown on a collapsed chat row. */
const ADMIN_INSPECT_LAST_MESSAGE_CHARS = 240;

export type AdminInspectedMessage = {
  id: number;
  role: "user" | "assistant";
  content: string;
  createdAt: Date;
};

/** Lightweight chat row for the inspector list: no message bodies. */
export type AdminInspectedChat = {
  id: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
  messageCount: number;
  lastMessagePreview: string | null;
  lastMessageAt: Date | null;
};

export type AdminInspectedFile = {
  id: number;
  name: string;
  folderName: string | null;
  mimeType: string;
  sizeBytes: number;
  updatedAt: Date;
  preview: string;
};

export type AdminChatListInput = {
  search?: string;
  limit?: number;
  offset?: number;
};

export type AdminChatListResult = {
  chats: AdminInspectedChat[];
  total: number;
};

function clampPageLimit(limit: number | undefined, fallback: number, max: number) {
  if (!limit || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(Math.floor(limit), 1), max);
}

function clampOffset(offset: number | undefined) {
  if (!offset || !Number.isFinite(offset) || offset < 0) return 0;
  return Math.floor(offset);
}

/** SQL predicate for rows an admin should actually see: internal marker
 * rows (tool activity renders as a chip, the rest are bookkeeping) are
 * excluded so counts match the bubbles shown and previews never leak a raw
 * `__nova_…__:` payload into the collapsed chat list. */
const visibleMessageWhere = sql.join(
  INTERNAL_MESSAGE_PREFIXES.map(
    prefix => sql`${chatMessages.content} not like ${`${prefix}%`}`,
  ),
  sql` and `,
);

/** Paginated, searchable chat list for one account: counts + previews only,
 * never message bodies, so opening the inspector stays fast at any scale. */
export async function getUserChatsForAdmin(
  userId: number,
  input: AdminChatListInput = {},
): Promise<AdminChatListResult> {
  const db = await requireDb();
  const limit = clampPageLimit(input.limit, ADMIN_INSPECT_CHATS_PAGE, ADMIN_INSPECT_CHATS_MAX);
  const offset = clampOffset(input.offset);
  const term = input.search?.trim() ?? "";
  const pattern = `%${term.replace(/[%_\\]/g, "\\$&")}%`;

  const searchFilter = term
    ? or(
        ilike(chats.title, pattern),
        sql`exists (select 1 from ${chatMessages} where ${chatMessages.chatId} = ${chats.id} and ${chatMessages.content} ilike ${pattern})`,
      )
    : undefined;

  const baseWhere = searchFilter
    ? and(eq(workspaces.ownerId, userId), searchFilter)
    : eq(workspaces.ownerId, userId);

  const [[totalRow], rows] = await Promise.all([
    db
      .select({ value: count() })
      .from(chats)
      .innerJoin(workspaces, eq(chats.workspaceId, workspaces.id))
      .where(baseWhere),
    db
      .select({
        id: chats.id,
        title: chats.title,
        createdAt: chats.createdAt,
        updatedAt: chats.updatedAt,
        messageCount: sql<number>`(select count(*)::int from ${chatMessages} where ${chatMessages.chatId} = ${chats.id} and ${visibleMessageWhere})`,
        lastMessagePreview: sql<string | null>`(select left(${chatMessages.content}, ${ADMIN_INSPECT_LAST_MESSAGE_CHARS}) from ${chatMessages} where ${chatMessages.chatId} = ${chats.id} and ${visibleMessageWhere} order by ${chatMessages.createdAt} desc, ${chatMessages.id} desc limit 1)`,
        lastMessageAt: sql<Date | string | null>`(select ${chatMessages.createdAt} from ${chatMessages} where ${chatMessages.chatId} = ${chats.id} and ${visibleMessageWhere} order by ${chatMessages.createdAt} desc, ${chatMessages.id} desc limit 1)`,
      })
      .from(chats)
      .innerJoin(workspaces, eq(chats.workspaceId, workspaces.id))
      .where(baseWhere)
      .orderBy(desc(chats.updatedAt), desc(chats.id))
      .limit(limit)
      .offset(offset),
  ]);

  return {
    total: Number(totalRow?.value ?? 0),
    chats: rows.map(row => ({
      ...row,
      messageCount: Number(row.messageCount ?? 0),
      lastMessageAt: row.lastMessageAt ? new Date(row.lastMessageAt) : null,
    })),
  };
}

export type AdminChatMessagesInput = {
  chatId: string;
  limit?: number;
  offset?: number;
};

export type AdminChatMessagesResult = {
  messages: AdminInspectedMessage[];
  total: number;
};

/** One page of a single chat's messages, oldest→newest within the page.
 * Returns undefined when the chat does not belong to the account. */
export async function getUserChatMessagesForAdmin(
  userId: number,
  input: AdminChatMessagesInput,
): Promise<AdminChatMessagesResult | undefined> {
  const db = await requireDb();
  const limit = clampPageLimit(input.limit, ADMIN_INSPECT_MESSAGES_PAGE, ADMIN_INSPECT_MESSAGES_MAX);
  const offset = clampOffset(input.offset);

  const [chat] = await db
    .select({ id: chats.id })
    .from(chats)
    .innerJoin(workspaces, eq(chats.workspaceId, workspaces.id))
    .where(and(eq(workspaces.ownerId, userId), eq(chats.id, input.chatId)))
    .limit(1);
  if (!chat) return undefined;

  const [[totalRow], rows] = await Promise.all([
    db.select({ value: count() }).from(chatMessages).where(eq(chatMessages.chatId, input.chatId)),
    db
      .select({ id: chatMessages.id, role: chatMessages.role, content: chatMessages.content, createdAt: chatMessages.createdAt })
      .from(chatMessages)
      .where(eq(chatMessages.chatId, input.chatId))
      .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
      .limit(limit)
      .offset(offset),
  ]);

  return {
    total: Number(totalRow?.value ?? 0),
    messages: rows
      .map(row => ({ ...row, createdAt: new Date(row.createdAt) }))
      .reverse(),
  };
}

export type AdminFileListInput = {
  search?: string;
  folder?: string;
  sort?: "updated" | "name" | "size";
  limit?: number;
  offset?: number;
};

export type AdminFileListResult = {
  files: AdminInspectedFile[];
  total: number;
  folders: string[];
};

/** Paginated, searchable, sortable file list for one account. Size and
 * preview are computed in SQL so full content is never pulled for a list. */
export async function getUserFilesForAdmin(
  userId: number,
  input: AdminFileListInput = {},
): Promise<AdminFileListResult> {
  const db = await requireDb();
  const limit = clampPageLimit(input.limit, ADMIN_INSPECT_FILES_PAGE, ADMIN_INSPECT_FILES_MAX);
  const offset = clampOffset(input.offset);
  const term = input.search?.trim() ?? "";
  const pattern = `%${term.replace(/[%_\\]/g, "\\$&")}%`;

  const conditions = [eq(workspaces.ownerId, userId)];
  if (input.folder && input.folder !== "all") {
    conditions.push(
      input.folder === "(root)"
        ? isNull(workspaceFiles.folderId)
        : eq(workspaceFolders.name, input.folder),
    );
  }
  if (term) {
    conditions.push(
      or(
        ilike(workspaceFiles.name, pattern),
        ilike(workspaceFolders.name, pattern),
        ilike(workspaceFiles.content, pattern),
      )!,
    );
  }
  const where = and(...conditions);

  const orderBy =
    input.sort === "name"
      ? [asc(workspaceFiles.name), desc(workspaceFiles.id)]
      : input.sort === "size"
        ? [sql`coalesce(length(${workspaceFiles.content}), 0) desc`, desc(workspaceFiles.updatedAt)]
        : [desc(workspaceFiles.updatedAt), desc(workspaceFiles.id)];

  const [[totalRow], rows, folderRows] = await Promise.all([
    db
      .select({ value: count() })
      .from(workspaceFiles)
      .innerJoin(workspaces, eq(workspaceFiles.workspaceId, workspaces.id))
      .leftJoin(workspaceFolders, eq(workspaceFiles.folderId, workspaceFolders.id))
      .where(where),
    db
      .select({
        id: workspaceFiles.id,
        name: workspaceFiles.name,
        folderName: workspaceFolders.name,
        mimeType: workspaceFiles.mimeType,
        sizeBytes: sql<number>`coalesce(length(${workspaceFiles.content}), 0)`,
        preview: sql<string>`coalesce(left(${workspaceFiles.content}, ${ADMIN_INSPECT_PREVIEW_CHARS}), '')`,
        updatedAt: workspaceFiles.updatedAt,
      })
      .from(workspaceFiles)
      .innerJoin(workspaces, eq(workspaceFiles.workspaceId, workspaces.id))
      .leftJoin(workspaceFolders, eq(workspaceFiles.folderId, workspaceFolders.id))
      .where(where)
      .orderBy(...orderBy)
      .limit(limit)
      .offset(offset),
    db
      .selectDistinct({ name: workspaceFolders.name })
      .from(workspaceFiles)
      .innerJoin(workspaces, eq(workspaceFiles.workspaceId, workspaces.id))
      .leftJoin(workspaceFolders, eq(workspaceFiles.folderId, workspaceFolders.id))
      .where(eq(workspaces.ownerId, userId)),
  ]);

  const folders = folderRows
    .map(row => row.name)
    .filter((name): name is string => Boolean(name))
    .sort();
  const hasRoot = await db
    .select({ id: workspaceFiles.id })
    .from(workspaceFiles)
    .innerJoin(workspaces, eq(workspaceFiles.workspaceId, workspaces.id))
    .where(and(eq(workspaces.ownerId, userId), isNull(workspaceFiles.folderId)))
    .limit(1);
  if (hasRoot.length > 0) folders.unshift("(root)");

  return {
    total: Number(totalRow?.value ?? 0),
    folders,
    files: rows.map(file => ({
      ...file,
      sizeBytes: Number(file.sizeBytes ?? 0),
    })),
  };
}

/** Full content of a single file, but only when it belongs to that account's workspace. */
export async function getUserFileContentForAdmin(userId: number, fileId: number) {
  const db = await requireDb();
  const [file] = await db
    .select({
      id: workspaceFiles.id,
      name: workspaceFiles.name,
      mimeType: workspaceFiles.mimeType,
      content: workspaceFiles.content,
    })
    .from(workspaceFiles)
    .innerJoin(workspaces, eq(workspaceFiles.workspaceId, workspaces.id))
    .where(and(eq(workspaces.ownerId, userId), eq(workspaceFiles.id, fileId)));
  return file;
}
