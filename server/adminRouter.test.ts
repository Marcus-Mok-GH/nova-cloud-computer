import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

type ManagedUser = { id: number; name: string | null; email: string | null; role: "user" | "admin" | "developer"; bannedAt: Date | null; createdAt: Date; lastSignedIn: Date };

const users = new Map<number, ManagedUser>();
const overviewSpy = vi.fn(async () => ({
  totals: { users: users.size, admins: [...users.values()].filter(user => user.role === "admin").length, chats: 3, messages: 12, projects: 2, tasks: 5, automations: 1, workspaces: users.size, telegramLinked: 1, activeAgentRuns: 0 },
  recentUsers: [...users.values()].slice(0, 5),
  recentAgentRuns: [],
}));
const listUsersSpy = vi.fn(async () => [...users.values()]);
const setUserRoleSpy = vi.fn(async (userId: number, role: "user" | "admin") => {
  const user = users.get(userId);
  if (!user) return undefined;
  user.role = role;
  return user;
});
const setUserBannedSpy = vi.fn(async (userId: number, banned: boolean) => {
  const user = users.get(userId);
  if (!user) return undefined;
  user.bannedAt = banned ? new Date() : null;
  return user;
});
const deleteUserSpy = vi.fn(async (userId: number) => users.delete(userId));
const userChatsSpy = vi.fn(async (userId: number, input?: { search?: string; limit?: number; offset?: number }) => ({
  total: 1,
  chats: [{ id: String(10 + userId), title: "Chat of user " + userId, createdAt: new Date(), updatedAt: new Date(), messageCount: 1, lastMessagePreview: "hello", lastMessageAt: new Date() }],
}));
const userChatMessagesSpy = vi.fn(async (userId: number, input: { chatId: string; limit?: number; offset?: number }) =>
  input.chatId === String(10 + userId)
    ? { total: 1, messages: [{ id: 1, role: "user" as const, content: "hello", createdAt: new Date() }] }
    : undefined);
const userFilesSpy = vi.fn(async (userId: number, input?: { search?: string; folder?: string; sort?: string; limit?: number; offset?: number }) => ({
  total: 1,
  folders: ["(root)"],
  files: [{ id: 20 + userId, name: `notes-${userId}.txt`, folderName: null, mimeType: "text/plain", sizeBytes: 11, updatedAt: new Date(), preview: "hello world" }],
}));
const userFileContentSpy = vi.fn(async (userId: number, fileId: number) =>
  fileId === 20 + userId ? { id: fileId, name: `notes-${userId}.txt`, mimeType: "text/plain", content: "hello world" } : undefined);
const countOtherActiveAdminsSpy = vi.fn(async (userId: number) =>
  [...users.values()].filter(u => u.id !== userId && (u.role === "admin" || u.role === "developer") && !u.bannedAt).length);
const getUserRoleForAdminSpy = vi.fn(async (userId: number) => users.get(userId)?.role);

const databaseStatusSpy = vi.fn(async () => ({
  activeBackend: "primary" as const,
  failoverAvailable: true,
  backends: [
    { backend: "primary" as const, configured: true, down: false, cooldownRemainingMs: 0, lastError: null, lastErrorAt: null, active: true, host: "primary.example.tech", probe: null },
    { backend: "backup" as const, configured: true, down: true, cooldownRemainingMs: 12_000, lastError: "connection reset", lastErrorAt: 1, active: false, host: "backup.example.tech", probe: null },
  ],
  reconciliation: { enabled: false, roles: [], readError: null },
}));

const replicationStatusSpy = vi.fn(async () => ({
  streams: [
    { slot: "nova_neon_slot", applicationName: "nova_neon_sub", state: "streaming", active: true, lag: "00:00:00.001234" },
    { slot: "nova_backup2_slot", applicationName: "nova_backup2_sub", state: "streaming", active: true, lag: "00:00:00.004567" },
  ],
  readError: null,
}));

vi.mock("./db/status", () => ({
  getDatabaseStatus: databaseStatusSpy,
  getReplicationStatus: replicationStatusSpy,
}));

vi.mock("./admin", () => ({
  getAdminOverview: overviewSpy,
  listUsersForAdmin: listUsersSpy,
  setUserRoleForAdmin: setUserRoleSpy,
  setUserBannedForAdmin: setUserBannedSpy,
  deleteUserForAdmin: deleteUserSpy,
  countOtherActiveAdmins: countOtherActiveAdminsSpy,
  getUserRoleForAdmin: getUserRoleForAdminSpy,
  getUserChatsForAdmin: userChatsSpy,
  getUserChatMessagesForAdmin: userChatMessagesSpy,
  getUserFilesForAdmin: userFilesSpy,
  getUserFileContentForAdmin: userFileContentSpy,
}));

const { appRouter } = await import("./routers");

type UserRow = TrpcContext["user"];
function contextFor(user: UserRow): TrpcContext {
  return { user, req: { protocol: "https", headers: {} } as TrpcContext["req"], res: {} as TrpcContext["res"] };
}
function userRow(id: number, role: "user" | "admin" | "developer" = "user"): UserRow {
  return { id, openId: `user-${id}`, name: `User ${id}`, email: `user${id}@example.com`, loginMethod: "test", role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() };
}

describe("Nova admin console API", () => {
  beforeEach(() => { users.clear(); vi.clearAllMocks(); });

  it("lets an admin read the overview and user list", async () => {
    users.set(1, { id: 1, name: "Owner", email: "owner@example.com", role: "admin", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    const overview = await caller.admin.overview();
    expect(overview.totals).toMatchObject({ users: 2, admins: 1, chats: 3, messages: 12 });
    expect(await caller.admin.users()).toHaveLength(2);
  });

  it("blocks non-admins and anonymous callers from every admin endpoint", async () => {
    const member = appRouter.createCaller(contextFor(userRow(7, "user")));
    await expect(member.admin.overview()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.users()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.setUserRole({ userId: 1, role: "admin" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.setUserBanned({ userId: 1, banned: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.deleteUser({ userId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.userChats({ userId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.userChatMessages({ userId: 1, chatId: "12" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.userFiles({ userId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.userFileContent({ userId: 1, fileId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const anonymous = appRouter.createCaller(contextFor(null));
    await expect(anonymous.admin.overview()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(anonymous.admin.databaseStatus({ probe: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.databaseStatus()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(anonymous.admin.replicationStatus()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.admin.replicationStatus()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("reports the database chain to an admin and forwards the probe flag", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));

    const routing = await caller.admin.databaseStatus();
    expect(routing).toMatchObject({ activeBackend: "primary", failoverAvailable: true });
    expect(routing.backends.map(backend => backend.backend)).toEqual(["primary", "backup"]);
    expect(databaseStatusSpy).toHaveBeenLastCalledWith({ probe: false });

    await caller.admin.databaseStatus({ probe: true });
    expect(databaseStatusSpy).toHaveBeenLastCalledWith({ probe: true });

    // The input is optional: opening the tab must not need a payload at all.
    await caller.admin.databaseStatus(undefined);
    expect(databaseStatusSpy).toHaveBeenLastCalledWith({ probe: false });
  });

  it("reports replication streams to admins and to the developer rank", async () => {
    const admin = appRouter.createCaller(contextFor(userRow(1, "admin")));
    const dev = appRouter.createCaller(contextFor(userRow(9, "developer")));

    const fromAdmin = await admin.admin.replicationStatus();
    expect(fromAdmin.streams.map(stream => stream.slot)).toEqual(["nova_neon_slot", "nova_backup2_slot"]);
    expect(fromAdmin.readError).toBeNull();

    // The developer rank supersedes admin, so the Dev menu works for it too.
    await dev.admin.replicationStatus();
    expect(replicationStatusSpy).toHaveBeenCalledTimes(2);
  });

  it("promotes and demotes accounts through an admin caller", async () => {
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    const promoted = await caller.admin.setUserRole({ userId: 2, role: "admin" });
    expect(promoted).toMatchObject({ success: true, user: { id: 2, role: "admin" } });
    const demoted = await caller.admin.setUserRole({ userId: 2, role: "user" });
    expect(demoted).toMatchObject({ success: true, user: { id: 2, role: "user" } });
  });

  it("lets an admin demote themselves while another active admin exists", async () => {
    users.set(1, { id: 1, name: "Owner", email: "owner@example.com", role: "admin", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "admin", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    const result = await caller.admin.setUserRole({ userId: 1, role: "user" });
    expect(result.user.role).toBe("user");
    users.set(1, { ...users.get(1)!, role: "admin" }); // restore for later tests
    users.set(2, { ...users.get(2)!, role: "user" }); // restore for later tests
  });

  it("refuses self-promotion and refuses self-demotion for the last active admin", async () => {
    users.set(1, { id: 1, name: "Owner", email: "owner@example.com", role: "admin", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "admin", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    await expect(caller.admin.setUserRole({ userId: 1, role: "admin" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Temporarily make the caller the only active admin.
    const helper = users.get(2);
    if (helper) users.set(2, { ...helper, role: "user" });
    await expect(caller.admin.setUserRole({ userId: 1, role: "user" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    if (helper) users.set(2, { ...helper });
  });

  it("does not count banned admins when deciding if self-demotion is safe", async () => {
    users.set(1, { id: 1, name: "Owner", email: "owner@example.com", role: "admin", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    users.set(2, { id: 2, name: "Admin2", email: "admin2@example.com", role: "admin", bannedAt: new Date(), createdAt: new Date(), lastSignedIn: new Date() });
    await expect(caller.admin.setUserRole({ userId: 1, role: "user" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
  });

  it("reports unknown accounts as not found", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    await expect(caller.admin.setUserRole({ userId: 999, role: "admin" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.admin.setUserBanned({ userId: 999, banned: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.admin.deleteUser({ userId: 999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("bans and unbans accounts through an admin caller", async () => {
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    const banned = await caller.admin.setUserBanned({ userId: 2, banned: true });
    expect(banned.user.bannedAt).toBeInstanceOf(Date);
    const unbanned = await caller.admin.setUserBanned({ userId: 2, banned: false });
    expect(unbanned.user.bannedAt).toBeNull();
  });

  it("refuses to let an admin ban or delete their own account", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    await expect(caller.admin.setUserBanned({ userId: 1, banned: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.deleteUser({ userId: 1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("deletes another account through an admin caller", async () => {
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    await expect(caller.admin.deleteUser({ userId: 2 })).resolves.toEqual({ success: true });
    expect(users.has(2)).toBe(false);
  });

  it("lets an admin inspect another account's chats and files", async () => {
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    const chats = await caller.admin.userChats({ userId: 2 });
    expect(chats.total).toBe(1);
    expect(chats.chats).toHaveLength(1);
    expect(chats.chats[0]).toMatchObject({ title: "Chat of user 2", messageCount: 1, lastMessagePreview: "hello" });
    const messages = await caller.admin.userChatMessages({ userId: 2, chatId: "12" });
    expect(messages.total).toBe(1);
    expect(messages.messages[0]).toMatchObject({ role: "user", content: "hello" });
    await expect(caller.admin.userChatMessages({ userId: 2, chatId: "999" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const files = await caller.admin.userFiles({ userId: 2 });
    expect(files.total).toBe(1);
    expect(files.folders).toEqual(["(root)"]);
    expect(files.files[0]).toMatchObject({ name: "notes-2.txt", sizeBytes: 11, preview: "hello world" });
    const content = await caller.admin.userFileContent({ userId: 2, fileId: 22 });
    expect(content).toMatchObject({ content: "hello world" });
  });

  it("reports a missing inspected file as not found", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1, "admin")));
    await expect(caller.admin.userFileContent({ userId: 2, fileId: 999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("lets the developer reach the console and refuses to change the developer rank", async () => {
    users.set(1, { id: 1, name: "Dev", email: "mokmarcus068@gmail.com", role: "developer", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    users.set(2, { id: 2, name: "Helper", email: "helper@example.com", role: "user", bannedAt: null, createdAt: new Date(), lastSignedIn: new Date() });
    const caller = appRouter.createCaller(contextFor(userRow(1, "developer")));
    await expect(caller.admin.overview()).resolves.toMatchObject({ totals: { users: 2 } });
    await expect(caller.admin.setUserRole({ userId: 1, role: "user" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.setUserRole({ userId: 1, role: "admin" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
