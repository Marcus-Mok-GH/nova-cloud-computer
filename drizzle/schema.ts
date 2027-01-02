import { sql } from "drizzle-orm";
import { bigint, boolean, index, integer, jsonb, pgEnum, pgTable, serial, text, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";

/** Internal Nova profile mapped one-to-one to the immutable Neon Auth subject. */
export const userRole = pgEnum("user_role", ["user", "admin", "developer"]);
export const projectStatus = pgEnum("project_status", ["active", "archived"]);
export const taskStatus = pgEnum("task_status", ["todo", "in_progress", "done"]);
// "mistral" is the legacy stored identifier for Nova's built-in AI gateway.
export const modelProvider = pgEnum("model_provider", ["anthropic", "openai", "gemini", "custom", "mistral"]);
export const modelCompatibility = pgEnum("model_compatibility", ["openai", "anthropic"]);
export const chatMessageRole = pgEnum("chat_message_role", ["user", "assistant"]);
export const agentVmRunStatus = pgEnum("agent_vm_run_status", ["queued", "running", "succeeded", "failed", "cancelled", "disabled"]);
export const automationKind = pgEnum("automation_kind", ["workspace_digest"]);
export const automationRunStatus = pgEnum("automation_run_status", ["running", "succeeded", "failed", "skipped"]);
export const userAutomationFrequency = pgEnum("user_automation_frequency", ["hourly", "daily", "weekdays", "weekly", "custom"]);
export const siteDeploymentStatus = pgEnum("site_deployment_status", ["deploying", "live", "failed", "deleted"]);
/** Ledger of segmented agent runs: one row per user message that starts agent work. */
export const agentRunStatus = pgEnum("agent_run_status", ["running", "awaiting_continue", "completed", "stopped", "failed"]);
/** One deferred request admitted to the peak-hours inference queue. */
export const inferenceQueueStatus = pgEnum("inference_queue_status", ["waiting", "running", "completed", "failed", "cancelled"]);
/** Lifecycle of an agent action the user must confirm: pending review, executed (approved and carried out), denied (declined), or failed (approved but not carried out, e.g. the wallet ran out of budget). */
export const agentApprovalStatus = pgEnum("agent_approval_status", ["pending", "executed", "denied", "failed"]);
/** Lifecycle of an env-var value request the agent raised in a chat: waiting on the user's secure input, fulfilled (value saved), or dismissed. */
export const envVarRequestStatus = pgEnum("env_var_request_status", ["pending", "fulfilled", "cancelled"]);
/** Lifecycle of a durable background process: alive and beating, closed normally, or dead-lettered once its resume budget is spent. */
export const runningProcessStatus = pgEnum("running_process_status", ["running", "completed", "failed"]);

export const users = pgTable("users", { id: serial("id").primaryKey(), openId: varchar("openId", { length: 64 }).notNull().unique(), name: text("name"), email: varchar("email", { length: 320 }), loginMethod: varchar("loginMethod", { length: 64 }), role: userRole("role").default("user").notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(), lastSignedIn: timestamp("lastSignedIn", { withTimezone: true }).defaultNow().notNull(), bannedAt: timestamp("bannedAt", { withTimezone: true }), /** Incremented on every test-account sign-in; older session tokens are rejected so only one device holds the account at a time. NULL for regular accounts. */ sessionEpoch: integer("sessionEpoch"), username: varchar("username", { length: 64 }).unique(), onboardingSource: varchar("onboardingSource", { length: 120 }), onboardingUseCase: varchar("onboardingUseCase", { length: 120 }), onboardingExperience: varchar("onboardingExperience", { length: 40 }), onboardingCompletedAt: timestamp("onboardingCompletedAt", { withTimezone: true }), onboardingCountry: varchar("onboardingCountry", { length: 2 }), preferredLanguage: varchar("preferredLanguage", { length: 16 }), onboardingCountryPromptedAt: timestamp("onboardingCountryPromptedAt", { withTimezone: true }), /** The client IP the account was created from - dummy-account detection counts fresh signups per IP. */ signupIp: varchar("signupIp", { length: 45 }), /** First-run flow (OnboardingFlow) completion: when the account finished or skipped it. NULL until the flow has run to an ending, so a new device still offers it. */ onboardingFlowCompletedAt: timestamp("onboardingFlowCompletedAt", { withTimezone: true }), /** The first job captured in the first-run flow, kept so the flow can be replayed from Profile with its answers intact. */ onboardingFirstJob: text("onboardingFirstJob"), /** The background captured alongside the first job in the first-run flow. */ onboardingFirstJobContext: text("onboardingFirstJobContext") });
/** Merged authentication subjects that must continue resolving to one Nova user. */
export const userIdentityAliases = pgTable("user_identity_aliases", {
  openId: varchar("openId", { length: 64 }).primaryKey(),
  userId: integer("userId").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
});

export type User = typeof users.$inferSelect; export type InsertUser = typeof users.$inferInsert;
// `browserSandboxId` records the workspace's desktop-GUI sandbox (the browse
// tool's Chrome machine); the workspace VM above and it are separate
// machines with separate lifecycles. `snapshotId` and `snapshotRevision` keep
// an E2B workspace checkpoint that can restore files without re-uploading.
export const workspaces = pgTable("workspaces", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), name: varchar("name", { length: 120 }).notNull(), description: text("description"), persistentSandboxId: varchar("persistentSandboxId", { length: 256 }), snapshotId: varchar("snapshotId", { length: 256 }), fileRevision: integer("fileRevision").default(0).notNull(), snapshotRevision: integer("snapshotRevision"), browserSandboxId: varchar("browserSandboxId", { length: 256 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("workspaces_owner_unique").on(table.ownerId)]);
export const projects = pgTable("projects", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), name: varchar("name", { length: 160 }).notNull(), description: text("description"), persistentSandboxId: varchar("persistentSandboxId", { length: 256 }), status: projectStatus("status").default("active").notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() });
export const tasks = pgTable("tasks", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), projectId: integer("projectId").notNull().references(() => projects.id, { onDelete: "cascade" }), title: varchar("title", { length: 240 }).notNull(), notes: text("notes"), status: taskStatus("status").default("todo").notNull(), position: integer("position").default(0).notNull(), dueAt: timestamp("dueAt", { withTimezone: true }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() });
export const customModels = pgTable("custom_models", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), name: varchar("name", { length: 120 }).notNull(), modelId: varchar("modelId", { length: 240 }).notNull(), baseUrl: varchar("baseUrl", { length: 2048 }).notNull(), compatibility: modelCompatibility("compatibility").notNull(), encryptedApiKey: text("encryptedApiKey").notNull(), supportsImageInput: boolean("supportsImageInput").default(false).notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("custom_models_workspace_name_unique").on(table.workspaceId, table.name)]);
export const workspaceSettings = pgTable("workspace_settings", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), activeProvider: modelProvider("activeProvider").default("anthropic").notNull(), activeModelId: varchar("activeModelId", { length: 240 }).default("claude-sonnet").notNull(), activeCustomModelId: integer("activeCustomModelId").references(() => customModels.id, { onDelete: "set null" }), workspaceRules: text("workspaceRules"), communicationStyle: text("communicationStyle"), // Personalisation mode: whether Nova learns lasting preferences, the
// distilled profile built by the guided setup, and the structured knobs.
personalisationEnabled: boolean("personalisationEnabled").default(false).notNull(), personalisationProfile: text("personalisationProfile"), personalisationTone: varchar("personalisationTone", { length: 60 }), personalisationDetail: varchar("personalisationDetail", { length: 20 }), personalisationProactiveness: varchar("personalisationProactiveness", { length: 20 }), personalisationExpertise: varchar("personalisationExpertise", { length: 20 }), // The personality the composer picker last selected. "default" and the
// built-in voice are implicit (no row); a user-defined id points at
// workspace_personalities. Kept as a plain string so a deleted row simply
// falls back to Default rather than breaking the workspace.
activePersonalityId: varchar("activePersonalityId", { length: 40 }).default("default").notNull(), // The IANA timezone last seen from the user's browser (or named over Telegram). Automation schedules are wall-clock in a timezone, so Telegram runs reuse this saved zone instead of guessing one. NULL until a web chat supplies it or the user names one.
timezone: varchar("timezone", { length: 80 }), // The coarse location label the user explicitly shared in Settings (e.g. "Lisbon, Portugal") - shown to the agent for local context. NULL unless the user opts in; raw coordinates are never stored. Clearing the setting removes the label.
locationLabel: varchar("locationLabel", { length: 120 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("workspace_settings_workspace_unique").on(table.workspaceId)]);
/**
 * User-defined personalities: the named presets the composer picker selects
 * and Settings manages. Default (Nova's own voice) is not a row here - it is
 * the implicit built-in the workspace falls back to. Each row is a bundle of
 * the structured personalisation controls plus free-form instructions.
 */
export const workspacePersonalities = pgTable("workspace_personalities", { id: varchar("id", { length: 40 }).primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), name: varchar("name", { length: 40 }).notNull(), instructions: text("instructions"), detail: varchar("detail", { length: 20 }), collaboration: varchar("collaboration", { length: 20 }), expertise: varchar("expertise", { length: 20 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [index("workspace_personalities_workspace_idx").on(table.workspaceId)]);
/**
 * Workspace environment variables the owner sets in Settings. The agent knows
 * their names (a prompt block lists them) but never their values; on a
 * deploy_website call the model passes the NAMES it wants attached, and the
 * server resolves the values here and writes them onto the Netlify site.
 * Values are encrypted at rest with the same credential box as BYOK keys.
 */
export const workspaceEnvVars = pgTable("workspace_env_vars", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 128 }).notNull(),
  encryptedValue: text("encryptedValue").notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [uniqueIndex("workspace_env_vars_workspace_name_unique").on(table.workspaceId, table.name)]);

export const workspaceFolders = pgTable("workspace_folders", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), parentId: integer("parentId").references((): any => workspaceFolders.id, { onDelete: "cascade" }), name: varchar("name", { length: 160 }).notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("workspace_folders_parent_name_unique").on(table.workspaceId, table.parentId, table.name)]);
export const workspaceFiles = pgTable("workspace_files", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), folderId: integer("folderId").references(() => workspaceFolders.id, { onDelete: "set null" }), name: varchar("name", { length: 240 }).notNull(), content: text("content").default("").notNull(), mimeType: varchar("mimeType", { length: 120 }).default("text/plain").notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("workspace_files_folder_name_unique").on(table.workspaceId, table.folderId, table.name)]);
export const workspaceSkills = pgTable("workspace_skills", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), name: varchar("name", { length: 64 }).notNull(), description: varchar("description", { length: 1024 }).notNull(), body: text("body").default("").notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("workspace_skills_owner_name_unique").on(table.ownerId, table.name)]);
export const chats = pgTable("chats", {
  id: varchar("id", { length: 24 }).primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  title: varchar("title", { length: 160 }).notNull(),
  /** "personal" - an ordinary Nova conversation or a 1:1 chat with one agent. "team" - a group chat where several agents collaborate toward teamGoal. */
  kind: varchar("kind", { length: 16 }).default("personal").notNull(),
  /** The agent this personal conversation belongs to; null for ordinary Nova chats. */
  agentId: integer("agentId").references((): any => agentProfiles.id, { onDelete: "set null" }),
  /** The shared goal an agent team chat works toward. */
  teamGoal: text("teamGoal"),
  /**
   * The email thread this chat holds - set only on chats opened by inbound
   * mail. Unique per agent, so a thread resolves to exactly one chat even when
   * two of its messages arrive at the same instant; null on every other chat.
   */
  emailThreadId: varchar("emailThreadId", { length: 200 }),
  /** The chat's selected model id from shared/models.ts; null = the default free model (nova-pro). */
  model: varchar("model", { length: 64 }),
  /**
   * The chat's selected deep-thinking effort for its model ("auto" | "low" |
   * "medium" | "high" | "max" from shared/models.ts); null = auto. Stored
   * alongside the model so a run reads both in one row and the gateway can
   * apply the effort on reasoning-capable models.
   */
  effort: varchar("effort", { length: 16 }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("chats_agent_email_thread_unique").on(table.workspaceId, table.agentId, table.emailThreadId),
]);
export const chatMessages = pgTable("chat_messages", { id: serial("id").primaryKey(), chatId: varchar("chatId", { length: 24 }).notNull().references(() => chats.id, { onDelete: "cascade" }), role: chatMessageRole("role").notNull(), content: text("content").notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull() }, table => [index("chat_messages_chat_created_at_idx").on(table.chatId, table.createdAt)]);
export const conversationMemories = pgTable("conversation_memories", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), chatId: varchar("chatId", { length: 24 }).references(() => chats.id, { onDelete: "cascade" }),
  /** The agent this memory belongs to; null = the workspace's shared (default Nova) memory scope. Each personal agent remembers on its own. */
  agentId: integer("agentId").references((): any => agentProfiles.id, { onDelete: "cascade" }),
  kind: varchar("kind", { length: 32 }).default("conversation").notNull(), title: varchar("title", { length: 300 }).notNull(), summary: text("summary").notNull(), tags: varchar("tags", { length: 500 }), content: text("content").notNull(), s3Uri: varchar("s3Uri", { length: 500 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [index("conversation_memories_owner_updated_idx").on(table.ownerId, table.updatedAt)]);
export const telegramBotSettings = pgTable("telegram_bot_settings", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), encryptedBotToken: text("encryptedBotToken").notNull(), chatId: varchar("chatId", { length: 64 }), botUsername: varchar("botUsername", { length: 128 }), botDisplayName: varchar("botDisplayName", { length: 256 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("telegram_bot_settings_workspace_unique").on(table.workspaceId)]);
export const apiKeys = pgTable("api_keys", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), name: varchar("name", { length: 120 }).notNull(), keyHash: varchar("keyHash", { length: 64 }).notNull().unique(), keyPreview: varchar("keyPreview", { length: 40 }).notNull(), /** What the key may do: "inference" calls the model API, "workspace" drives the agent's computer. */ scope: varchar("scope", { length: 16 }).default("inference").notNull(), lastUsedAt: timestamp("lastUsedAt", { withTimezone: true }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [index("api_keys_owner_idx").on(table.ownerId)]);
/** Domain ownership verifications: the DNS record name and token that must resolve for a domain to be accepted, plus whether the last check passed. Codified from the production schema (applied there directly, outside the migration folder) so folder-built databases match the serving schema. */
export const domainVerifications = pgTable("domain_verifications", { id: serial("id").primaryKey(), domain: varchar("domain", { length: 256 }).notNull(), verificationToken: varchar("verificationToken", { length: 256 }).notNull(), dnsRecordName: varchar("dnsRecordName", { length: 256 }).notNull(), status: varchar("status", { length: 32 }).default("pending").notNull(), checkedAt: timestamp("checkedAt", { withTimezone: true }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("domain_verifications_domain_unique").on(table.domain)]);
export type DomainVerification = typeof domainVerifications.$inferSelect;
export type InsertDomainVerification = typeof domainVerifications.$inferInsert;
// Legacy physical table/index names for the built-in gateway's allowances.
export const inferenceAllowances = pgTable("mistral_inference_allowances", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), usedRequests: integer("usedRequests").default(0).notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("mistral_inference_allowances_workspace_unique").on(table.workspaceId)]);
export const dailyCredits = pgTable("daily_credits", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), creditDay: varchar("creditDay", { length: 10 }).notNull(), region: varchar("region", { length: 32 }).default("global").notNull(), allocatedCredits: integer("allocatedCredits").notNull(), usedCredits: integer("usedCredits").default(0).notNull(), inputTokens: integer("inputTokens").default(0).notNull(), outputTokens: integer("outputTokens").default(0).notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("daily_credits_owner_day_unique").on(table.ownerId, table.creditDay), index("daily_credits_owner_day_idx").on(table.ownerId, table.creditDay)]);
export const imageGenerationQuotas = pgTable("image_generation_quotas", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), quotaDay: varchar("quotaDay", { length: 10 }).notNull(), usedImages: integer("usedImages").default(0).notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("image_generation_quotas_owner_day_unique").on(table.ownerId, table.quotaDay)]);
export const agentVmRuns = pgTable("agent_vm_runs", { id: serial("id").primaryKey(), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), provider: varchar("provider", { length: 32 }).default("e2b").notNull(), sandboxId: varchar("sandboxId", { length: 256 }), task: text("task").notNull(), status: agentVmRunStatus("status").default("queued").notNull(), resultSummary: text("resultSummary"), errorMessage: varchar("errorMessage", { length: 1200 }), artifactFileId: integer("artifactFileId").references(() => workspaceFiles.id, { onDelete: "set null" }), chatId: varchar("chatId", { length: 24 }), startedAt: timestamp("startedAt", { withTimezone: true }), completedAt: timestamp("completedAt", { withTimezone: true }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [index("agent_vm_runs_workspace_created_idx").on(table.workspaceId, table.createdAt)]);
export const automations = pgTable("automations", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), kind: automationKind("kind").default("workspace_digest").notNull(), enabled: boolean("enabled").default(false).notNull(), scheduleCronTaskUid: varchar("scheduleCronTaskUid", { length: 65 }).unique(), lastRunAt: timestamp("lastRunAt", { withTimezone: true }), lastError: varchar("lastError", { length: 1200 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("automations_workspace_kind_unique").on(table.workspaceId, table.kind), index("automations_owner_enabled_idx").on(table.ownerId, table.enabled)]);
export const automationRuns = pgTable("automation_runs", { id: serial("id").primaryKey(), automationId: integer("automationId").notNull().references(() => automations.id, { onDelete: "cascade" }), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }), runKey: varchar("runKey", { length: 96 }).notNull(), status: automationRunStatus("status").default("running").notNull(), summary: text("summary"), errorMessage: varchar("errorMessage", { length: 1200 }), artifactFileId: integer("artifactFileId").references(() => workspaceFiles.id, { onDelete: "set null" }), startedAt: timestamp("startedAt", { withTimezone: true }).defaultNow().notNull(), completedAt: timestamp("completedAt", { withTimezone: true }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("automation_runs_automation_run_key_unique").on(table.automationId, table.runKey), index("automation_runs_owner_created_idx").on(table.ownerId, table.createdAt)]);

/** Automations created from a natural-language request and compiled into an executable definition. */
export const userAutomations = pgTable("user_automations", {
  id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 120 }).notNull(), instructions: text("instructions").notNull(), frequency: userAutomationFrequency("frequency").default("daily").notNull(), scheduleCron: varchar("scheduleCron", { length: 64 }).notNull(), scheduleTimezone: varchar("scheduleTimezone", { length: 80 }).default("UTC").notNull(), executionPrompt: text("executionPrompt").notNull(), args: jsonb("args").$type<Record<string, unknown>>().default({}).notNull(), definition: jsonb("definition").$type<Record<string, unknown>>().default({}).notNull(), scheduleCronTaskUid: varchar("scheduleCronTaskUid", { length: 65 }).unique(), enabled: boolean("enabled").default(false).notNull(), lastRunAt: timestamp("lastRunAt", { withTimezone: true }), lastError: varchar("lastError", { length: 1200 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("user_automations_owner_idx").on(table.ownerId, table.createdAt)]);

/**
 * A one-time purchase of priority queue placement. The row holds one account's
 * most recent purchase. Buying *arms* it (`activatedAt` NULL); the one-hour
 * window (see PRIORITY_DURATION_MS in server/db.ts) starts only when the
 * account next sends a message, and runs from `activatedAt`. While the window
 * is open the account's requests are served ahead of standard ones whenever the
 * peak-hours queue is active. Buying again re-arms the purchase, so the next
 * message starts a fresh hour.
 */
export const priorityPurchases = pgTable("priority_purchases", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  purchasedAt: timestamp("purchasedAt", { withTimezone: true }).defaultNow().notNull(),
  activatedAt: timestamp("activatedAt", { withTimezone: true }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [uniqueIndex("priority_purchases_owner_unique").on(table.ownerId)]);
export type PriorityPurchase = typeof priorityPurchases.$inferSelect;

/**
 * A one-time purchase of a credit bundle.
 *
 * One row per purchase, identified by the provider's payment id so a replayed
 * or retried webhook can never grant the same bundle twice (the unique index is
 * the idempotency guard, not a check-then-insert). Purchased credits are kept
 * out of the monthly ledger on purpose: that ledger's balance is derived from
 * what the subscription allocates, so folding bought credits into it would make
 * a lapsed subscription appear to still hold credits.
 *
 * `remainingCredits` counts down as the bundle is spent; `credits` records the
 * original size so the account can be shown what it bought.
 */
export const creditPurchases = pgTable("credit_purchases", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Provider payment id - the idempotency key for webhook replays. */
  providerPaymentId: varchar("providerPaymentId", { length: 120 }).notNull(),
  /** Bundle slug from shared/creditTopUps.ts (e.g. "topup-10"). */
  productId: varchar("productId", { length: 40 }).notNull(),
  priceCents: integer("priceCents").notNull(),
  currency: varchar("currency", { length: 8 }).notNull(),
  credits: integer("credits").notNull(),
  remainingCredits: integer("remainingCredits").notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("credit_purchases_payment_unique").on(table.providerPaymentId),
  index("credit_purchases_owner_idx").on(table.ownerId, table.createdAt),
]);
export type CreditPurchase = typeof creditPurchases.$inferSelect;

/**
 * A one-time purchase of a usage boost (top-up).
 *
 * A boost raises the account's daily usage limit to `multiplier` x the base
 * allowance for `expiresAt` (30 days from purchase). One row per purchase,
 * identified by the provider's payment id so a replayed webhook can never
 * grant the same boost twice. Boosts are kept out of the subscription ledger:
 * a lapsed subscription must not inherit a paid boost's allowance, and a boost
 * never changes the plan or model access.
 *
 * `multiplier` is stored so the effective daily limit can be resolved without
 * re-reading the product catalogue, and `expiresAt` is the instant the boost
 * stops lifting the cap.
 */
export const usageBoosts = pgTable("usage_boosts", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Provider payment id - the idempotency key for webhook replays. */
  providerPaymentId: varchar("providerPaymentId", { length: 120 }).notNull(),
  /** Boost product slug, e.g. "boost-1.5x". */
  productId: varchar("productId", { length: 40 }).notNull(),
  priceCents: integer("priceCents").notNull(),
  currency: varchar("currency", { length: 8 }).notNull(),
  multiplier: integer("multiplierThousandths").notNull(),
  /** When the boost stops lifting the daily cap. */
  expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("usage_boosts_payment_unique").on(table.providerPaymentId),
  index("usage_boosts_owner_idx").on(table.ownerId, table.createdAt),
]);
export type UsageBoost = typeof usageBoosts.$inferSelect;

/**
 * Referral events: one successful referral of a NEW account grants both
 * parties a one-time usage bonus (stackable, consumed before the daily and
 * paid allowances). `refereeId` is unique - an account can only ever be
 * referred once - and each referrer holds at most five referrals, so the
 * ledger stays bounded per account.
 */
export const referrals = pgTable("referrals", {
  id: serial("id").primaryKey(),
  // SET NULL (not cascade) both ways: deleting one party of a referral event
  // must not erase the event. A dangling referee row is that account's
  // one-claim marker; a dangling referrer row keeps the referrer's earned
  // bonus rows alive.
  /** The account whose link was used. */
  referrerId: integer("referrerId").references(() => users.id, { onDelete: "set null" }),
  /** The new account that signed up through the link. One per account, ever. */
  refereeId: integer("refereeId")
    .unique()
    .references(() => users.id, { onDelete: "set null" }),
  /** Bonus units granted to the referee: 0.5x their daily usage limit at grant time. */
  refereeBonusUnits: integer("refereeBonusUnits").notNull(),
  /** Bonus units granted to the referrer: 0.5x their daily usage limit at grant time. */
  referrerBonusUnits: integer("referrerBonusUnits").notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("referrals_referrer_idx").on(table.referrerId, table.createdAt)]);
export type Referral = typeof referrals.$inferSelect;

/**
 * The one-time usage bonuses a referral event mints: one row per owner per
 * event. A stack of referrals is a stack of rows; the pool is drained
 * oldest-first and, once exhausted, never replenishes - unlike the daily
 * allowance, nothing re-mints it at the midnight reset.
 */
export const referralBonuses = pgTable("referral_bonuses", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** The referral event that minted this row. SET NULL keeps an earned
   *  balance alive if the event row is ever deleted; the owner's own
   *  deletion still cascades its balances away. */
  referralId: integer("referralId").references(() => referrals.id, { onDelete: "set null" }),
  /** Units granted by this event. */
  units: integer("units").notNull(),
  /** Units already consumed out of this row. */
  usedUnits: integer("usedUnits").notNull().default(0),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("referral_bonuses_referral_owner_unique").on(table.referralId, table.ownerId),
  index("referral_bonuses_owner_idx").on(table.ownerId, table.id),
]);
export type ReferralBonus = typeof referralBonuses.$inferSelect;

/**
 * Savings balances: credits the account set aside from its two credit
 * sources, kept apart from one another.
 *
 * `daily_credit_savings` holds credits moved out of the daily-refreshing
 * allowance; `paid_credit_savings` holds credits moved out of a purchased
 * bundle. The two are never merged - the daily balance EXPIRES at a 00:00
 * UTC boundary, while the paid balance never expires.
 *
 * Each balance is ONE row per account, not one row per deposit: the daily pot
 * is capped at a single day's allowance, and a cap computed as a cross-row
 * aggregate is read from the statement SNAPSHOT, so two concurrent set-asides
 * would both see the same pre-race total and both pass the guard - the pot
 * would end up over its cap. A single row per account can be locked with
 * `FOR UPDATE`, so the loser's re-read sees the winner's committed total and
 * refuses.
 */
export const dailyCreditSavings = pgTable("daily_credit_savings", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Credits ever moved into this savings balance. */
  credits: integer("credits").notNull().default(0),
  /** How many of them are still unspent. */
  remainingCredits: integer("remainingCredits").notNull().default(0),
  /**
   * When the balance is forfeited: the 00:00 UTC boundary that ends the day
   * AFTER the midnight reset it survived. A balance funded on day D is
   * spendable on day D and on day D+1, and is gone at 00:00 UTC on day D+2.
   *
   * Expiring at the SAME midnight the balance was funded would be a trap -
   * the credits would leave the day's allowance and vanish before they could
   * be spent, while the allowance refilled to its full size anyway - so the
   * deadline lands on the boundary after the reset the balance survived.
   */
  expiresAt: timestamp("expiresAt", { withTimezone: true })
    .default(sql`((date_trunc('day', (now() AT TIME ZONE 'utc')) + interval '2 days') AT TIME ZONE 'utc')`)
    .notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("daily_credit_savings_owner_key").on(table.ownerId),
]);
export const paidCreditSavings = pgTable("paid_credit_savings", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Credits ever moved into this savings balance. */
  credits: integer("credits").notNull().default(0),
  /** How many of them are still unspent. */
  remainingCredits: integer("remainingCredits").notNull().default(0),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("paid_credit_savings_owner_key").on(table.ownerId),
]);
export type DailyCreditSaving = typeof dailyCreditSavings.$inferSelect;
export type PaidCreditSaving = typeof paidCreditSavings.$inferSelect;

/** Webhook update ids Nova has already handled - dedupes Telegram redeliveries. */
export const telegramUpdateLog = pgTable("telegram_update_log", { updateId: bigint("updateId", { mode: "number" }).primaryKey(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull() });
export const agentStopRequests = pgTable("agent_stop_requests", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), chatId: varchar("chatId", { length: 24 }), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull() }, table => [index("agent_stop_requests_owner_idx").on(table.ownerId, table.createdAt)]);

/**
 * Error log for failed Nova-model API requests. Only failures routed to
 * Nova's built-in model (`nova-pro`, `ownedBy: "nova"`) are recorded; BYOK
 * failures stay with the workspace's own provider and are never stored here.
 * Surfaced in the admin console notification tab, which `adminProcedure`
 * restricts to admins and developers.
 */
export const novaApiErrorLogs = pgTable("nova_api_error_logs", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: varchar("endpoint", { length: 240 }).default("/api/v1/chat/completions").notNull(),
  method: varchar("method", { length: 16 }).default("POST").notNull(),
  modelId: varchar("modelId", { length: 240 }).default("nova-pro").notNull(),
  statusCode: integer("statusCode").notNull(),
  errorKind: varchar("errorKind", { length: 64 }),
  errorCode: varchar("errorCode", { length: 64 }),
  errorMessage: varchar("errorMessage", { length: 1200 }).notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  /** When an operator viewed this notification; null while it is unread. The sidebar badge counts only rows where this is null. */
  readAt: timestamp("readAt", { withTimezone: true }),
}, table => [index("nova_api_error_logs_created_idx").on(table.createdAt), index("nova_api_error_logs_owner_created_idx").on(table.ownerId, table.createdAt)]);
export type NovaApiErrorLog = typeof novaApiErrorLogs.$inferSelect;
export const userSubscriptions = pgTable("user_subscriptions", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), plan: varchar("plan", { length: 24 }).default("free").notNull(), status: varchar("status", { length: 24 }).default("inactive").notNull(), provider: varchar("provider", { length: 24 }).default("whop").notNull(), whopMembershipId: varchar("whopMembershipId", { length: 64 }), whopUserId: varchar("whopUserId", { length: 64 }), whopCheckoutConfigId: varchar("whopCheckoutConfigId", { length: 64 }), currentPeriodStart: timestamp("currentPeriodStart", { withTimezone: true }), currentPeriodEnd: timestamp("currentPeriodEnd", { withTimezone: true }), cancelAtPeriodEnd: boolean("cancelAtPeriodEnd").default(false).notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("user_subscriptions_owner_unique").on(table.ownerId), index("user_subscriptions_membership_idx").on(table.whopMembershipId)]);

export const monthlyCredits = pgTable("monthly_credits", { id: serial("id").primaryKey(), ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }), creditMonth: varchar("creditMonth", { length: 7 }).notNull(), allocatedCredits: integer("allocatedCredits").notNull(), usedCredits: integer("usedCredits").default(0).notNull(), inputTokens: integer("inputTokens").default(0).notNull(), outputTokens: integer("outputTokens").default(0).notNull(), createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("monthly_credits_owner_month_unique").on(table.ownerId, table.creditMonth), index("monthly_credits_owner_month_idx").on(table.ownerId, table.creditMonth)]);

export const whopWebhookEvents = pgTable("whop_webhook_events", { id: serial("id").primaryKey(), eventId: varchar("eventId", { length: 128 }).notNull(), eventType: varchar("eventType", { length: 64 }), membershipId: varchar("membershipId", { length: 64 }), receivedAt: timestamp("receivedAt", { withTimezone: true }).defaultNow().notNull() }, table => [uniqueIndex("whop_webhook_events_event_unique").on(table.eventId)]);

export type UserSubscription = typeof userSubscriptions.$inferSelect;
export type MonthlyCredit = typeof monthlyCredits.$inferSelect;

export type Workspace = typeof workspaces.$inferSelect; export type Project = typeof projects.$inferSelect; export type Task = typeof tasks.$inferSelect; export type CustomModel = typeof customModels.$inferSelect; export type WorkspaceSettings = typeof workspaceSettings.$inferSelect; export type WorkspaceEnvVar = typeof workspaceEnvVars.$inferSelect; export type WorkspaceFolder = typeof workspaceFolders.$inferSelect; export type WorkspaceFile = typeof workspaceFiles.$inferSelect; export type WorkspaceSkill = typeof workspaceSkills.$inferSelect; export type Chat = typeof chats.$inferSelect; export type ChatMessage = typeof chatMessages.$inferSelect; export type ConversationMemory = typeof conversationMemories.$inferSelect; export type TelegramBotSettings = typeof telegramBotSettings.$inferSelect; export type ApiKey = typeof apiKeys.$inferSelect; export type InferenceAllowance = typeof inferenceAllowances.$inferSelect; export type DailyCredit = typeof dailyCredits.$inferSelect; export type ImageGenerationQuota = typeof imageGenerationQuotas.$inferSelect; export type AgentVmRun = typeof agentVmRuns.$inferSelect; export type AgentStopRequest = typeof agentStopRequests.$inferSelect; export type TelegramUpdateLog = typeof telegramUpdateLog.$inferSelect; export type Automation = typeof automations.$inferSelect; export type AutomationRun = typeof automationRuns.$inferSelect; export type UserAutomation = typeof userAutomations.$inferSelect;

export const siteDeployments = pgTable("site_deployments", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  siteId: varchar("siteId", { length: 64 }).notNull(),
  siteName: varchar("siteName", { length: 160 }),
  siteUrl: varchar("siteUrl", { length: 512 }).notNull(),
  /** Stable short ID the agent targets a site by, e.g. 'd-01'. Shared by every run row of the same site. */
  deploymentKey: varchar("deploymentKey", { length: 16 }),
  /** Short description of what this deployment is, written by the agent at creation. */
  description: varchar("description", { length: 240 }),
  status: siteDeploymentStatus("status").default("deploying").notNull(),
  fileCount: integer("fileCount").default(0).notNull(),
  error: varchar("error", { length: 1200 }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("site_deployments_workspace_created_idx").on(table.workspaceId, table.createdAt)]);

export const agentRuns = pgTable("agent_runs", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  chatId: varchar("chatId", { length: 24 }).notNull().references(() => chats.id, { onDelete: "cascade" }),
  channel: varchar("channel", { length: 32 }).default("telegram").notNull(),
  status: agentRunStatus("status").default("running").notNull(),
  segment: integer("segment").default(0).notNull(),
  notifyChatId: varchar("notifyChatId", { length: 64 }),
  errorMessage: varchar("errorMessage", { length: 1200 }),
  startedAt: timestamp("startedAt", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completedAt", { withTimezone: true }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("agent_runs_workspace_status_idx").on(table.workspaceId, table.status), index("agent_runs_chat_idx").on(table.chatId)]);

/** Payload a deferred queue item needs to run after it leaves the queue. */
export type InferenceQueuePayload = {
  /** Web/Telegram: attachment context appended to the agent turn but hidden from the bubble. */
  uploadContext?: string;
  /** Web/Telegram: base64 image attachments for the run. */
  images?: string[];
  /** Web: exact approved plan revision for a queued chat request. */
  planApprovalRevision?: string;
  /** Telegram: the chat id the deferred reply is pushed to. */
  notifyChatId?: string;
  /** Web/Telegram: exact clean user message so deferred runs keep the automation guard inputs. */
  scheduleUserMessage?: string;
  /** Web: browser IANA timezone captured at admission for deferred automation runs. */
  scheduleTimezone?: string;
  /** Web: location label the user shared in Settings, captured at admission (absent = not shared). */
  locationLabel?: string;
  /** Inference API: the requested model id. */
  modelId?: string;
  /** Inference API: the BYOK row selected at admission, so a later active-model change cannot reroute the request. */
  customModelId?: number | null;
  /** Inference API: the normalized OpenAI-style messages to complete. */
  messages?: unknown[];
  /** Inference API: whether the caller asked for a streamed response. */
  stream?: boolean;
};

/**
 * A single FIFO queue for messages that arrive during the peak window. The
 * worker admits one row at a time (status running) so the shared inference
 * pool is never saturated; every other row waits and can read its position.
 */
export const inferenceQueue = pgTable("inference_queue", {
  id: serial("id").primaryKey(),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** "web", "telegram", or "api" - how the deferred result is delivered. */
  channel: varchar("channel", { length: 32 }).notNull(),
  status: inferenceQueueStatus("status").default("waiting").notNull(),
  chatId: varchar("chatId", { length: 24 }).references(() => chats.id, { onDelete: "set null" }),
  content: text("content").notNull(),
  payload: jsonb("payload").$type<InferenceQueuePayload>().default({}).notNull(),
  result: jsonb("result").$type<Record<string, unknown>>(),
  errorMessage: varchar("errorMessage", { length: 1200 }),
  /** Claims so far; a stale sweep stops retrying a row once it hits the cap. */
  attempts: integer("attempts").default(0).notNull(),
  /** Denormalized billing priority at admission; priority rows are claimed first. */
  priority: boolean("priority").default(false).notNull(),
  startedAt: timestamp("startedAt", { withTimezone: true }),
  completedAt: timestamp("completedAt", { withTimezone: true }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("inference_queue_status_id_idx").on(table.status, table.id), index("inference_queue_owner_status_idx").on(table.ownerId, table.status)]);
export type InferenceQueueItem = typeof inferenceQueue.$inferSelect;

/**
 * A personal agent in a workspace - Nova's Cue-style agent identity. Each
 * agent carries its own name/role/instructions, a Nova-native identity (an
 * internal email alias), and a spending wallet the
 * user tops up as a credit budget. Agents chat in 1:1 conversations and in
 * team chats (see chats.kind / chat_agents).
 */
export const agentProfiles = pgTable("agent_profiles", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 80 }).notNull(),
  role: varchar("role", { length: 120 }),
  instructions: text("instructions"),
  /** Nova-internal mail address, e.g. `mira-4f2a@nova.local`. */
  emailAlias: varchar("emailAlias", { length: 160 }).notNull(),
  /** AgentMail inbox id once the agent has a real inbox; null until provisioned. */
  agentmailInboxId: varchar("agentmailInboxId", { length: 120 }),
  /**
   * The agent's real, routable AgentMail address, e.g. `mira-4f2a@agentmail.to`.
   * Null falls back to the Nova-internal alias (AgentMail not configured, or
   * provisioning failed), so agent identity never depends on the mail provider.
   */
  agentmailAddress: varchar("agentmailAddress", { length: 200 }),
  /**
   * Spending budget in workspace credits the user grants this agent. Null
   * means the wallet has no cap at all (unlimited - an empty budget field in
   * the Agents dialog stores this).
   */
  walletBudgetCredits: integer("walletBudgetCredits").default(500),
  /** Credits spent from approved purchases. Remaining = budget - spent. */
  walletSpentCredits: integer("walletSpentCredits").default(0).notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("agent_profiles_workspace_name_unique").on(table.workspaceId, table.name),
  uniqueIndex("agent_profiles_workspace_alias_unique").on(table.workspaceId, table.emailAlias),
]);
export type AgentProfileRow = typeof agentProfiles.$inferSelect;

/** Membership of an agent in a team chat, in turn order. */
export const chatAgents = pgTable("chat_agents", {
  id: serial("id").primaryKey(),
  chatId: varchar("chatId", { length: 24 }).notNull().references(() => chats.id, { onDelete: "cascade" }),
  agentId: integer("agentId").notNull().references(() => agentProfiles.id, { onDelete: "cascade" }),
  /** Roster order: teammates take their turn in this order. */
  position: integer("position").default(0).notNull(),
}, table => [uniqueIndex("chat_agents_chat_agent_unique").on(table.chatId, table.agentId)]);
export type ChatAgentRow = typeof chatAgents.$inferSelect;

/**
 * An agent action awaiting (or having received) the user's confirmation:
 * wallet purchases and outbound agent email are always gated this way. The
 * approval row doubles as the wallet's transaction history.
 */
export const agentApprovals = pgTable("agent_approvals", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  ownerId: integer("ownerId").notNull().references(() => users.id, { onDelete: "cascade" }),
  agentId: integer("agentId").notNull().references(() => agentProfiles.id, { onDelete: "cascade" }),
  /** The chat the request was made from; null when the chat was deleted. */
  chatId: varchar("chatId", { length: 24 }).references(() => chats.id, { onDelete: "set null" }),
  /** "wallet_purchase" | "send_email" - which gated action this is. */
  action: varchar("action", { length: 32 }).notNull(),
  /** Action-specific payload: purchase {item, amountCredits, note?} / email {to, subject, body}. */
  params: jsonb("params").$type<Record<string, unknown>>().default({}).notNull(),
  status: agentApprovalStatus("status").default("pending").notNull(),
  /** Outcome text the agent and user see once decided. */
  resultSummary: text("resultSummary"),
  decidedAt: timestamp("decidedAt", { withTimezone: true }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  index("agent_approvals_owner_status_idx").on(table.ownerId, table.status),
  index("agent_approvals_agent_status_idx").on(table.agentId, table.status),
]);
export type AgentApprovalRow = typeof agentApprovals.$inferSelect;

/**
 * A value request the agent raised from a chat: it needs an environment
 * variable whose value only the user can supply (an API key), so the web
 * composer is replaced with a secure value input until the request is
 * fulfilled or dismissed. The request carries the NAME only - the value goes
 * straight into the encrypted workspace_env_vars row and never passes through
 * this table, the model, or a chat message.
 */
export const envVarRequests = pgTable("env_var_requests", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** The chat the request was raised from; nulled when that chat is deleted. */
  chatId: varchar("chatId", { length: 24 }).references(() => chats.id, { onDelete: "set null" }),
  name: varchar("name", { length: 128 }).notNull(),
  /** Why the variable is needed, shown next to the secure input. */
  reason: varchar("reason", { length: 400 }),
  status: envVarRequestStatus("status").default("pending").notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("env_var_requests_chat_status_idx").on(table.chatId, table.status)]);
export type EnvVarRequestRow = typeof envVarRequests.$inferSelect;

/**
 * Agent mail, both outbound (delivered through AgentMail, or to the
 * workspace's internal mailbox when AgentMail is not configured) and inbound
 * (pulled from each agent's AgentMail inbox). `fromAgentId` is null for an
 * inbound message from an external address; `toAgentId` is null for outbound
 * mail addressed to the workspace owner or an external recipient.
 */
export const agentEmails = pgTable("agent_emails", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** Sending agent; null for inbound mail from an external address. */
  fromAgentId: integer("fromAgentId").references(() => agentProfiles.id, { onDelete: "cascade" }),
  /** Receiving agent; null = the workspace owner or an external recipient. */
  toAgentId: integer("toAgentId").references((): any => agentProfiles.id, { onDelete: "set null" }),
  /** "outbound" when an agent sent it, "inbound" when it arrived in an inbox. */
  direction: varchar("direction", { length: 16 }).default("outbound").notNull(),
  /** Envelope sender address (agent address or external sender). */
  fromAddress: varchar("fromAddress", { length: 200 }),
  /** Envelope recipient address (agent address, owner email, or external). */
  toAddress: varchar("toAddress", { length: 200 }),
  /** AgentMail message id, used to dedupe inbound syncs. Null for internal mail. */
  messageId: varchar("messageId", { length: 200 }),
  /**
   * AgentMail thread id. A thread is one email conversation, so every message
   * that shares it belongs to the same chat; resolution goes through
   * chats.emailThreadId, which is what makes that mapping race-free. Null for
   * internal mail.
   */
  threadId: varchar("threadId", { length: 200 }),
  /**
   * The chat this message's run happened in, recorded when the claim wins.
   * Nulled when that chat is deleted (the thread then opens a fresh chat on
   * its next message).
   */
  chatId: varchar("chatId", { length: 24 }).references(() => chats.id, { onDelete: "set null" }),
  /**
   * When the receiving agent claimed the one auto-reply for this inbound email.
   * The claim is a conditional UPDATE, so a webhook retry can never send the
   * same reply twice. It is set before the run, so it means "claimed", not
   * "answered".
   */
  autoRepliedAt: timestamp("autoRepliedAt", { withTimezone: true }),
  /** When the auto-reply was actually delivered. Null until a reply is sent. */
  autoReplySentAt: timestamp("autoReplySentAt", { withTimezone: true }),
  subject: varchar("subject", { length: 240 }).notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  index("agent_emails_workspace_created_idx").on(table.workspaceId, table.createdAt),
  index("agent_emails_thread_idx").on(table.threadId),
  uniqueIndex("agent_emails_message_id_unique").on(table.messageId),
]);
export type AgentEmailRow = typeof agentEmails.$inferSelect;

/**
 * editor: the coding specialist's resumable slice state. The autonomous loop
 * runs in bounded time slices (one serverless invocation each); when a slice
 * ends before the task is finished, its conversation and progress are stored
 * here so the next slice resumes exactly where this one stopped instead of
 * restarting the task from a bare prompt. Messages are stored untyped
 * (JSONB) and validated by the coder loop on resume.
 */
export type EditorCheckpointPayload = {
  messages: Array<Record<string, unknown>>;
  writtenPaths: string[];
  commandsRun: number;
  roundsRun: number;
  sliceCount: number;
};

export type RunningProcessPayload = {
  /** editor: the coding task, its supporting context, and the target language. */
  task?: string;
  context?: string;
  language?: string;
  /** editor: resumable slice state (conversation + progress) between slices. */
  editorCheckpoint?: EditorCheckpointPayload;
  /** agent_run: the segmented-run ledger row this segment belongs to, and the segment it was executing. */
  runId?: number;
  segment?: number;
  /** Whether the run may chain continuation segments (plain web/telegram runs yes, team chats no). */
  chainable?: boolean;
};
/**
 * Durable ledger of background work in flight. Every long-lived process - an
 * agent-run segment, an autonomous editor (coding specialist) task - registers a
 * row BEFORE it starts working and beats it while it runs. When Vercel kills the
 * invocation the heartbeat stops with the process, so a later sweep finds the
 * orphaned row in the database and resumes the work in a fresh invocation instead
 * of losing it - an interrupted editor task keeps running on its own, and the
 * main agent does not have to recall its sub-agents by hand.
 */
export const runningProcesses = pgTable("running_processes", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspaceId").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** The conversation the work belongs to: the resume posts its result here, and sibling processes in the same chat defer to each other. */
  chatId: varchar("chatId", { length: 24 }).references(() => chats.id, { onDelete: "cascade" }),
  /** "editor" - one autonomous coding-specialist task. "agent_run" - one segment of a segmented agent run. */
  kind: varchar("kind", { length: 32 }).default("editor").notNull(),
  status: runningProcessStatus("status").default("running").notNull(),
  /** Everything a fresh invocation needs to pick the work back up. */
  payload: jsonb("payload").$type<RunningProcessPayload>().default({}).notNull(),
  /** Liveness beacon. A row whose beacon stopped while its status is still running is a process the platform killed mid-flight. */
  heartbeatAt: timestamp("heartbeatAt", { withTimezone: true }).defaultNow().notNull(),
  /** Resume claims so far; the reaper dead-letters a row once it burns through the cap instead of retrying a doomed task forever. */
  attempts: integer("attempts").default(0).notNull(),
  errorMessage: varchar("errorMessage", { length: 1200 }),
  startedAt: timestamp("startedAt", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completedAt", { withTimezone: true }),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  index("running_processes_status_heartbeat_idx").on(table.status, table.heartbeatAt),
  index("running_processes_chat_idx").on(table.chatId),
]);
export type RunningProcess = typeof runningProcesses.$inferSelect;
/** Two-way reconciliation state: one row per role assignment epoch (active/standby) so failback can pick the newer side as source. */
export const dbReconciliationState = pgTable("db_reconciliation_state", {
  databaseRole: varchar("database_role", { length: 16 }).primaryKey(),
  epoch: integer("epoch").default(0).notNull(),
  lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }).defaultNow().notNull(),
});
export type DbReconciliationState = typeof dbReconciliationState.$inferSelect;
export type InsertDbReconciliationState = typeof dbReconciliationState.$inferInsert;
