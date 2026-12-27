import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { adminProcedure, router } from "./_core/trpc";
import { countOtherActiveAdmins, deleteUserForAdmin, getAdminOverview, getUserChatMessagesForAdmin, getUserChatsForAdmin, getUserFileContentForAdmin, getUserFilesForAdmin, getUserRoleForAdmin, listUsersForAdmin, setUserBannedForAdmin, setUserRoleForAdmin } from "./admin";
import { clearNovaApiErrorLogs, listNovaApiErrorLogs, markNovaApiErrorLogsRead } from "./novaApiErrors";
import { getDatabaseStatus, getReplicationStatus } from "./db/status";

const managedRole = z.enum(["user", "admin"]);

export const adminRouter = router({
  /** System-wide counts and recent activity for the admin overview. */
  overview: adminProcedure.query(() => getAdminOverview()),

  /** Every registered account, newest first. */
  users: adminProcedure.query(() => listUsersForAdmin()),

  /** Promote or demote an account. An admin can demote themselves, but only
   * while another active admin exists, so the console cannot lock out its last
   * admin by accident. */
  setUserRole: adminProcedure
    .input(z.object({ userId: z.number().int().positive(), role: managedRole }))
    .mutation(async ({ ctx, input }) => {
      // The developer rank is pinned to one account and cannot be reassigned or
      // overwritten from the console.
      if ((await getUserRoleForAdmin(input.userId)) === "developer") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The developer rank is fixed and cannot be changed here.",
        });
      }
      if (ctx.user.id === input.userId) {
        if (input.role !== "user") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "You are already an admin.",
          });
        }
        const otherAdmins = await countOtherActiveAdmins(ctx.user.id);
        if (otherAdmins === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "You are the only active admin - promote someone else before demoting yourself.",
          });
        }
      }
      const updated = await setUserRoleForAdmin(input.userId, input.role);
      if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "That account is no longer available." });
      return { success: true, user: updated };
    }),

  /** Ban or unban an account. An admin can never ban themselves. */
  setUserBanned: adminProcedure
    .input(z.object({ userId: z.number().int().positive(), banned: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.user.id === input.userId && input.banned) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot ban your own account from the admin console." });
      }
      const updated = await setUserBannedForAdmin(input.userId, input.banned);
      if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "That account is no longer available." });
      return { success: true, user: updated };
    }),

  /** Paginated, searchable chat list for one account: counts + last-message
   * previews only, newest activity first. Message bodies load on demand. */
  userChats: adminProcedure
    .input(z.object({
      userId: z.number().int().positive(),
      search: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    }))
    .query(({ input }) => getUserChatsForAdmin(input.userId, input)),

  /** One page of a single chat's messages (oldest→newest within the page).
   * Pages walk backwards from the newest message; pass offset to go older. */
  userChatMessages: adminProcedure
    .input(z.object({
      userId: z.number().int().positive(),
      chatId: z.string().min(1),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
    }))
    .query(async ({ input }) => {
      const result = await getUserChatMessagesForAdmin(input.userId, input);
      if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "That chat is no longer available." });
      return result;
    }),

  /** Paginated, searchable file list for one account, with short previews. */
  userFiles: adminProcedure
    .input(z.object({
      userId: z.number().int().positive(),
      search: z.string().max(200).optional(),
      folder: z.string().max(240).optional(),
      sort: z.enum(["updated", "name", "size"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    }))
    .query(({ input }) => getUserFilesForAdmin(input.userId, input)),

  /** Full content of one file, only when it belongs to that account's workspace. */
  userFileContent: adminProcedure
    .input(z.object({ userId: z.number().int().positive(), fileId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const file = await getUserFileContentForAdmin(input.userId, input.fileId);
      if (!file) throw new TRPCError({ code: "NOT_FOUND", message: "That file is no longer available." });
      return file;
    }),

  /** Permanently delete an account with all of its workspace data. An admin can
   * never delete their own account here; use profile settings for that. */
  deleteUser: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.user.id === input.userId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot delete your own account from the admin console." });
      }
      const deleted = await deleteUserForAdmin(input.userId);
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "That account is no longer available." });
      return { success: true };
    }),

  /**
   * Failed Nova-model API requests, newest first. Reached only through
   * `adminProcedure`, so only admins and developers can read the error logs.
   */
  apiErrorLogs: adminProcedure
    .input(z.object({ limit: z.number().int().min(1).max(100).optional() }).optional())
    .query(({ input }) => listNovaApiErrorLogs(input?.limit)),

  /** Clears the Nova-model API error log. */
  clearApiErrorLogs: adminProcedure.mutation(async () => {
    const cleared = await clearNovaApiErrorLogs();
    return { success: true, cleared };
  }),

  /**
   * Marks API error notifications as read so the sidebar badge stops
   * counting them. Pass `ids` to mark only those rows; omit to mark all.
   */
  markApiErrorLogsRead: adminProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).max(100).optional() }).optional())
    .mutation(async ({ input }) => {
      const marked = await markNovaApiErrorLogsRead(input?.ids);
      return { success: true, marked };
    }),

  /**
   * Which database is serving right now and how each configured hop in the
   * failover chain is doing. `probe: true` dials every hop (and therefore wakes
   * a suspended compute) - the default reads only in-memory routing state.
   */
  databaseStatus: adminProcedure
    .input(
      z.object({ probe: z.boolean().optional() }).optional()
    )
    .query(({ input }) => getDatabaseStatus({ probe: input?.probe === true })),

  /**
   * Logical-replication streams on the active database: which standby slots
   * exist, whether each is live, and its replay lag. Feeds the developer-only
   * Dev menu in the top bar; `adminProcedure` because the slot names describe
   * the infrastructure.
   */
  replicationStatus: adminProcedure.query(() => getReplicationStatus()),
});
